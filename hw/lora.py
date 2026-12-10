"""Small per-writer adapters on a frozen synthesis network.

Instead of changing all 3.7 M weights of the network, an adapter trains a few
tensors next to it and leaves the network itself as it is:

  "lora"  for every targeted weight matrix W (frozen at its starting value W0)
          the weight used is  W0 + scale * low-rank product  of two thin
          factors (Hu et al. 2021, "LoRA").  The factor on the input side of
          the matrix starts small and random, the one on the output side at
          zero, so that training starts exactly at W0.
  "bias"  no low-rank part: only the extras below are trained (a control: how
          far do biases and peepholes alone get?)

Extras, trained in full next to the low-rank part:
  "bias"      every 1-D parameter: the LSTM biases and peepholes (W_ci, W_cf,
              W_co) and the biases of the window and the mixture head
  "newchars"  the rows of the three W_xh that read the characters appended to
              the pretrained alphabet (umlauts, sharp s ...): those start as
              copies of similar letters and have to move further than anything
              else, which a low-rank product does poorly (see hw/train.py:
              --new-char-boost, which acts on these rows)

Target groups of matrices: "lstm" (lstm1/2/3.W_xh), "window" (alpha, beta, k)
and "head" (the mixture layer: pi, mu, sd, ro, eos).

The scale.  With Adam every factor entry moves about the learning rate per
step, so the merged update grows with the rank r: about sqrt(r) times larger
at scale alpha / r with alpha = r (measured: |dW| of lstm2 after 3 steps 0.019
at r 2, 0.039 at r 8, 0.078 at r 32), about 1 / sqrt(r) at a fixed alpha.  A
rank sweep would then change the step size along with the capacity.  The
default "sqrt" scaling, alpha / sqrt(r) (Kalajdzievski 2023, "rsLoRA"), keeps
the step size about the same for every rank (0.109 / 0.110 / 0.110 / 0.115 at
r 2 / 8 / 32 / 128 with alpha 8), so that the rank only changes
what the update can express; "rank" is the original alpha / r.  The r is that
of the matrix (a rank above its smaller side is capped), and the scale of
every matrix is written into the header.

Everything the adapter holds is a *difference* to the base: biases and rows
as deltas that start at zero.  The merged weights are therefore always exactly
base + adapter, and the running average kept during training (hw/train.py) is
taken over these tensors: an average of low-rank products is not low-rank.
So what is saved is scale * avg(A) @ avg(B), not the average of the products
the training used (full fine-tuning saves the average of its weights); the two
differ by how A and B moved together within the averaging horizon.

An adapter is a plain dict {"header": {...}, "tensors": {name: tensor}}; the
header is JSON-able and says what the tensors mean.  It is saved with
torch.save and loads with weights_only=True.

The network reads each matrix at every one of up to 1250 time steps, so the
merged weights are built once per training step and the network is run on
them with torch.func.functional_call (hw/train.py); autograd then carries the
gradient of every use of W back to the adapter's few tensors in one go.
"""
from __future__ import annotations

import hashlib
import json
import math
import os

import torch
from torch import Tensor

FORMAT = "hw-adapter/1"
KINDS = ("lora", "bias")
SCALINGS = ("sqrt", "rank")
DEFAULT_ALPHA = 8.0
TARGETS = {
    "lstm": ["lstm1.W_xh", "lstm2.W_xh", "lstm3.W_xh"],
    "window": ["window.alpha.weight", "window.beta.weight", "window.k.weight"],
    "head": ["mixture.pi.weight", "mixture.mu.weight", "mixture.sd.weight", "mixture.ro.weight",
             "mixture.eos.weight"],
}
EXTRAS = ("bias", "newchars")
XH = ("lstm1.W_xh", "lstm2.W_xh", "lstm3.W_xh")


def input_dim(name: str) -> int:
    """Which dimension of the matrix the input runs along: the LSTM matrices
    are used as cat(x, h) @ W_xh (inputs, outputs), nn.Linear weights as
    x @ W.T (outputs, inputs)."""
    return 0 if name.endswith("W_xh") else 1


def new_char_rows(name: str, alphabet_size: int, n_base: int, hidden: int) -> list[int]:
    """Rows of W_xh `name` that read the characters with index n_base ..
    alphabet_size - 1 of the one-hot window (same layout as hw.train's
    'boosted' and model.extend_alphabet: after x for lstm1, after x and the
    lower layer's state for lstm2/3)."""
    off = 3 if name == "lstm1.W_xh" else 3 + hidden
    return [off + k for k in range(n_base, alphabet_size)]


# ------------------------------------------------------------------ creation
def lora_scale(alpha: float, rank: int, scaling: str) -> float:
    if scaling not in SCALINGS:
        raise ValueError(f"unknown scaling {scaling!r}")
    return alpha / math.sqrt(rank) if scaling == "sqrt" else alpha / rank


def no_saving(rank: int, shape) -> bool:
    """A low-rank pair of factors holds rank * (rows + columns) numbers; at or
    above rows * columns it is no smaller than the matrix itself."""
    return rank * (shape[0] + shape[1]) >= shape[0] * shape[1]


def create(state: dict[str, Tensor], kind: str = "lora", rank: int = 8, alpha: float | None = None,
           targets=("lstm", "window", "head"), extras=EXTRAS, n_base_chars: int | None = None,
           hidden: int = 400, seed: int = 0, scaling: str = "sqrt") -> dict:
    """A fresh adapter for the network whose weights are `state`: the merged
    weights equal `state` exactly.  `n_base_chars` is the size of the
    pretrained alphabet including the padding index (len(BASE_CHARSET) + 1);
    the rows of the characters after it are the "newchars" extra.  `alpha`
    (default DEFAULT_ALPHA) and `scaling` give the scale of the low-rank
    update, see the module docstring."""
    if kind not in KINDS:
        raise ValueError(f"unknown adapter kind {kind!r}")
    if scaling not in SCALINGS:
        raise ValueError(f"unknown scaling {scaling!r}")
    targets = [] if kind == "bias" else sorted(set(targets), key=list(TARGETS).index)
    extras = sorted(set(extras), key=EXTRAS.index)
    if kind == "lora" and rank < 1:
        raise ValueError("the rank must be at least 1")
    if not targets and not extras:
        raise ValueError("the adapter trains nothing: give targets or extras")
    for t in targets:
        if t not in TARGETS:
            raise ValueError(f"unknown target {t!r}")
    for e in extras:
        if e not in EXTRAS:
            raise ValueError(f"unknown extra {e!r}")
    alpha = float(DEFAULT_ALPHA if alpha is None else alpha)
    gen = torch.Generator().manual_seed(seed)
    header = {"format": FORMAT, "kind": kind, "rank": int(rank) if kind == "lora" else 0,
              "alpha": alpha if kind == "lora" else 0.0, "scaling": scaling if kind == "lora" else None,
              "targets": targets, "extras": extras, "matrices": {}, "rows": {}, "vectors": []}
    tensors: dict[str, Tensor] = {}
    for t in targets:
        for name in TARGETS[t]:
            W = state[name]
            n_in, n_out = (W.shape[0], W.shape[1]) if input_dim(name) == 0 else (W.shape[1], W.shape[0])
            r = min(rank, n_in, n_out)           # a rank above the smaller side adds nothing
            bound = 1.0 / math.sqrt(n_in)        # as nn.Linear's default init for a layer with n_in inputs
            a = (torch.rand(n_in, r, generator=gen) * 2 - 1) * bound
            b = torch.zeros(r, n_out)
            if input_dim(name) == 1:             # stored in the matrix's own orientation: (out, r) @ (r, in)
                a, b = a.T.contiguous(), b.T.contiguous()
            header["matrices"][name] = {"rank": r, "shape": list(W.shape), "scale": lora_scale(alpha, r, scaling)}
            tensors[name + ".lora_a"] = a
            tensors[name + ".lora_b"] = b
    if "newchars" in extras:
        if n_base_chars is None:
            raise ValueError("the newchars extra needs n_base_chars")
        v = state["lstm1.W_xh"].shape[0] - 3 - hidden
        for name in XH:
            rows = new_char_rows(name, v, n_base_chars, hidden)
            if rows:
                header["rows"][name] = rows
                tensors[name + ".rows"] = torch.zeros(len(rows), state[name].shape[1])
    if "bias" in extras:
        for name, p in state.items():
            if p.dim() == 1:
                header["vectors"].append(name)
                tensors[name + ".delta"] = torch.zeros_like(p)
    return {"header": header, "tensors": tensors}


# --------------------------------------------------------------- merging
def changed_names(adapter: dict) -> list[str]:
    h = adapter["header"]
    names = list(h["matrices"]) + [n for n in h["rows"] if n not in h["matrices"]] + list(h["vectors"])
    return list(dict.fromkeys(names))


def merged_tensor(name: str, w0: Tensor, adapter: dict) -> Tensor:
    """The weight `name` with the adapter applied; differentiable in the
    adapter's tensors (the same code merges for training and for saving, so
    what is saved is exactly what was trained)."""
    h, t = adapter["header"], adapter["tensors"]
    w = w0
    if name in h["matrices"]:
        # the scale is stored per matrix; adapters written before it was use alpha / rank
        scale = h["matrices"][name].get("scale", h["alpha"] / max(h["rank"], 1))
        a, b = t[name + ".lora_a"], t[name + ".lora_b"]
        w = w + scale * (a @ b if input_dim(name) == 0 else b @ a)
    if name in h["rows"]:
        idx = torch.tensor(h["rows"][name], dtype=torch.long, device=w.device)
        w = w.index_add(0, idx, t[name + ".rows"])
    if name in h["vectors"]:
        w = w + t[name + ".delta"]
    return w


def merged(base: dict[str, Tensor], adapter: dict) -> dict[str, Tensor]:
    """Only the weights the adapter changes, merged."""
    return {n: merged_tensor(n, base[n], adapter) for n in changed_names(adapter)}


def apply_adapter(base: dict[str, Tensor], adapter: dict) -> dict[str, Tensor]:
    """base state dict + adapter -> merged state dict (a new dict; `base` is
    not changed, the weights the adapter leaves alone are the same tensors)."""
    with torch.no_grad():
        out = dict(base)
        out.update({n: w.detach() for n, w in merged(base, adapter).items()})
    return out


# ----------------------------------------------------------------- training
def parameters(adapter: dict) -> list[Tensor]:
    """The adapter's tensors as trainable leaves (in a fixed order)."""
    out = []
    for name, t in adapter["tensors"].items():
        t.requires_grad_(True)
        out.append(t)
    return out


def with_tensors(adapter: dict, tensors: dict[str, Tensor]) -> dict:
    """The same adapter with other values (e.g. the running average)."""
    return {"header": adapter["header"], "tensors": tensors}


# --------------------------------------------------------------- reporting
def group_of(tensor_name: str) -> str:
    if tensor_name.endswith(".rows"):
        return "newchars"
    if tensor_name.endswith(".delta"):
        return "bias"
    w = tensor_name.rsplit(".lora_", 1)[0]
    return next(g for g, names in TARGETS.items() if w in names)


def adapter_info(adapter: dict) -> dict:
    """Kind, rank, alpha, targets, extras, trained parameters and size."""
    h = adapter["header"]
    n = sum(int(t.numel()) for t in adapter["tensors"].values())
    by_group: dict[str, int] = {}
    for name, t in adapter["tensors"].items():
        g = group_of(name)
        by_group[g] = by_group.get(g, 0) + int(t.numel())
    info = {k: h[k] for k in ("kind", "rank", "alpha", "targets", "extras")}
    info["scaling"] = h.get("scaling", "rank" if h["kind"] == "lora" else None)
    info["scales"] = {n: m.get("scale", h["alpha"] / max(h["rank"], 1)) for n, m in h["matrices"].items()}
    info.update(params=n, params_by_group=by_group, bytes_float32=4 * n, bytes_float16=2 * n)
    # matrices whose two factors hold at least as many numbers as the matrix: no saving there
    info["no_saving"] = [n for n, m in h["matrices"].items() if no_saving(m["rank"], m["shape"])]
    for k in ("base", "charset"):
        if k in h:
            info[k] = h[k]
    return info


# ----------------------------------------------------------------------- I/O
def save(adapter: dict, path: str):
    """Plain tensors and a JSON-able header (loads with weights_only=True)."""
    json.dumps(adapter["header"])                     # fails here rather than on load
    tensors = {n: t.detach().cpu().contiguous().clone() for n, t in adapter["tensors"].items()}
    tmp = path + ".part"
    torch.save({"header": adapter["header"], "tensors": tensors}, tmp)
    os.replace(tmp, path)


def load(path: str) -> dict:
    d = torch.load(path, map_location="cpu", weights_only=True)
    if d.get("header", {}).get("format") != FORMAT:
        raise ValueError(f"{path}: not an adapter of format {FORMAT}")
    return {"header": d["header"], "tensors": d["tensors"]}


def file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def base_state(base_dir: str, charset_chars: str, check: dict | None = None) -> dict[str, Tensor]:
    """The weights an adapter sits on: the checkpoint in `base_dir` with its
    alphabet extended to `charset_chars` exactly as hw.train does it.  With
    `check` (an adapter header's "base" entry) the checkpoint's sha256 must
    match."""
    from .charset import BASE_CHARSET, EXTRA_CHARS
    from .model import extend_alphabet, load_state

    path = os.path.join(base_dir, "model.pt")
    if check and check.get("sha256") and file_sha256(path) != check["sha256"]:
        raise ValueError(f"{path} is not the checkpoint this adapter was trained on")
    with open(os.path.join(base_dir, "meta.json"), encoding="utf-8") as f:
        old = json.load(f).get("charset", BASE_CHARSET)
    return extend_alphabet(load_state(path), old, charset_chars, EXTRA_CHARS)


def merge_files(base_dir: str, adapter_path: str) -> dict[str, Tensor]:
    """base checkpoint directory + adapter.pt -> merged state dict."""
    adapter = load(adapter_path)
    h = adapter["header"]
    return apply_adapter(base_state(base_dir, h["charset"], h.get("base")), adapter)
