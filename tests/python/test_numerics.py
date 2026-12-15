"""Training must never turn the weights into NaN.

Three adapter runs once did: a window component that had left the text
drifted, unseen by the loss, until (kappa - u) ** 2 left float32; the loss
stayed finite, its gradient did not (hw/model.py: WINDOW_LIMIT).  These tests
hold the things that now stand in the way: the cap in the teacher-forced
pass, the floor under the mixture head's log_sd (the same weak spot,
LOG_SD_FLOOR), and the training loop leaving out a step that is not a number.
"""
import json
import math
import os
import re

import pytest
import torch

import hw.model
from hw.model import LOG_SD_FLOOR, WINDOW_LIMIT, SynthesisNetwork

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
V, H = 12, 16


def tiny(seed=0):
    torch.manual_seed(seed)
    return SynthesisNetwork(V, hidden_size=H, window_components=3, mixtures=2)


def batch(seed=1, b=3, t=20, u=6):
    g = torch.Generator().manual_seed(seed)
    x = torch.randn(b, t, 3, generator=g) * 0.5
    x[..., 2] = (torch.rand(b, t, generator=g) < 0.2).float()
    return x, torch.randint(1, V, (b, u), generator=g), torch.full((b,), u)


def plain_forward(model, x, tokens, lengths):
    """The teacher-forced pass as it was before the cap: the plain formula at every step."""
    onehot = model.onehot(tokens, lengths)
    u = torch.arange(tokens.shape[1], dtype=x.dtype)
    inputs = torch.cat([x.new_zeros(x.shape[0], 1, 3), x[:, :-1]], dim=1)
    state, hs = model.initial_state(x.shape[0]), []
    for t in range(x.shape[1]):
        h, _, state = model.step(inputs[:, t], onehot, u, state)
        hs.append(h)
    return model.mixture(torch.stack(hs, dim=1))


def loss_and_gradients(model, out, x):
    for p in model.parameters():
        p.grad = None
    loss = -out.log_prob(x).mean()
    loss.backward()
    return float(loss.detach()), {n: p.grad.clone() for n, p in model.named_parameters() if p.grad is not None}


def finite(grads):
    return all(bool(torch.isfinite(g).all()) for g in grads.values())


@pytest.mark.parametrize("layer, push", [("k", 60.0), ("k", 200.0), ("alpha", 100.0), ("beta", 100.0)])
def test_a_runaway_window_component_keeps_the_gradient_finite(layer, push):
    x, tokens, lengths = batch()
    model = tiny()
    with torch.no_grad():
        getattr(model.window, layer).bias[0] += push
    # the plain formula: with k the loss is still a number (that is what made the fault silent), the gradient is not
    loss, grads = loss_and_gradients(model, plain_forward(model, x, tokens, lengths), x)
    assert not finite(grads)
    if (layer, push) == ("k", 60.0):
        assert math.isfinite(loss)
    # the pass training uses
    loss, grads = loss_and_gradients(model, model(x, tokens, lengths), x)
    assert math.isfinite(loss) and finite(grads)


def test_the_cap_holds_over_a_long_sequence_with_every_layer_at_the_limit():
    x, tokens, lengths = batch(t=1200, u=40)               # as long as a training piece gets
    model = tiny()
    with torch.no_grad():
        for layer in ("alpha", "beta", "k"):
            getattr(model.window, layer).bias.fill_(1e3)
    loss, grads = loss_and_gradients(model, model(x, tokens, lengths), x)
    assert math.isfinite(loss) and finite(grads)


@pytest.mark.parametrize("push", [-60.0, -200.0])
def test_a_runaway_mixture_component_keeps_the_gradient_finite(push, monkeypatch):
    x, tokens, lengths = batch()
    model = tiny()
    with torch.no_grad():
        model.mixture.sd.bias[0] = push                    # log_sd of one component, far below anything real
    # without the floor: at -60 the loss is still a number (the other component carries it), the gradient is not
    with monkeypatch.context() as m:
        m.setattr(hw.model, "LOG_SD_FLOOR", -math.inf)
        loss, grads = loss_and_gradients(model, model(x, tokens, lengths), x)
    assert not finite(grads)
    if push == -60.0:
        assert math.isfinite(loss)
    loss, grads = loss_and_gradients(model, model(x, tokens, lengths), x)
    assert math.isfinite(loss) and finite(grads)


def test_the_floor_changes_nothing_in_a_healthy_model(monkeypatch):
    x, tokens, lengths = batch()
    model = tiny()
    with torch.no_grad():
        model.mixture.sd.bias[0] = -8.0                    # tight, and still far above the floor
    assert float(model(x, tokens, lengths).log_sd1.detach().min()) > LOG_SD_FLOOR
    loss_a, grads_a = loss_and_gradients(model, model(x, tokens, lengths), x)
    monkeypatch.setattr(hw.model, "LOG_SD_FLOOR", -math.inf)
    loss_b, grads_b = loss_and_gradients(model, model(x, tokens, lengths), x)
    assert loss_a == loss_b and all(torch.equal(grads_a[n], grads_b[n]) for n in grads_a)


def test_the_cap_changes_nothing_in_a_healthy_model():
    x, tokens, lengths = batch()
    model = tiny()
    with torch.no_grad():                                  # as large as trained models get, and well below the cap
        model.window.k.bias[0] += 5.0
    plain, capped = plain_forward(model, x, tokens, lengths), model(x, tokens, lengths)
    for name in ("pi_logit", "mu1", "mu2", "log_sd1", "log_sd2", "rho", "eos_logit"):
        assert torch.equal(getattr(plain, name), getattr(capped, name)), name
    loss_a, grads_a = loss_and_gradients(model, plain, x)
    loss_b, grads_b = loss_and_gradients(model, model(x, tokens, lengths), x)
    assert loss_a == loss_b and all(torch.equal(grads_a[n], grads_b[n]) for n in grads_a)


def test_only_the_teacher_forced_pass_is_capped(monkeypatch):
    """Sampling computes the plain formula, as the browser engines do."""
    model = tiny()
    seen = []
    inner = model.window.forward
    monkeypatch.setattr(model.window, "forward", lambda h, kappa, u, limit=None: (seen.append(limit), inner(h, kappa, u, limit))[1])
    x, tokens, lengths = batch()
    model(x, tokens, lengths)
    assert seen and set(seen) == {WINDOW_LIMIT}
    seen.clear()
    model.sample(tokens, lengths, max_steps=5, generator=torch.Generator().manual_seed(0))
    assert seen and set(seen) == {None}


# -------------------------------------------- the training loop, on the writer's recordings
def have_data():
    return (os.path.isdir(os.path.join(ROOT, "data_cache", "finnbusse__handwriting-fable"))
            and os.path.exists(os.path.join(ROOT, "artifacts", "base", "model.pt")))


def scratch_cache(tmp_path):
    cache = tmp_path / "cache"
    cache.mkdir()
    for d in os.listdir(os.path.join(ROOT, "data_cache")):
        if d.startswith("finnbusse__"):
            os.symlink(os.path.join(ROOT, "data_cache", d), cache / d)
    return str(cache)


def small_run(tmp_path, out, *more):
    return ["--out", out, "--cache", scratch_cache(tmp_path), "--no-fetch", "--lines-only", "--no-legacy",
            "--limit-lines", "8", "--epoch-items", "8", "--batch", "2", "--sample-every", "0", "--threads", "2",
            "--adapter", "lora", "--lora-rank", "2", *more]


def break_steps(monkeypatch, which):
    """clip_grad_norm_ reports a gradient that is not a number at the steps `which` names (counted from 1)."""
    real, calls = torch.nn.utils.clip_grad_norm_, [0]

    def clip(params, max_norm, *a, **k):
        calls[0] += 1
        norm = real(params, max_norm, *a, **k)
        if which(calls[0]):
            for p in params:
                if p.grad is not None:
                    p.grad.fill_(float("nan"))
            return torch.tensor(float("nan"))
        return norm
    monkeypatch.setattr(torch.nn.utils, "clip_grad_norm_", clip)
    return calls


@pytest.mark.skipif(not have_data(), reason="needs data_cache and artifacts/base")
def test_a_step_that_is_not_a_number_is_left_out(tmp_path, monkeypatch, capsys):
    from hw import lora, train
    from hw.model import load_state

    monkeypatch.chdir(ROOT)
    out = str(tmp_path / "run")
    calls = break_steps(monkeypatch, lambda n: n in (2, 3))
    train.main(small_run(tmp_path, out, "--epochs", "2", "--step-log", "--lr", "0.002", "--lr-final", "0.0002"))
    assert calls[0] == 8                                                    # 2 epochs of 4 steps, none repeated
    text = capsys.readouterr().out
    assert "step 2 (epoch 1) left out" in text and "step 3 (epoch 1) left out" in text
    # the learning-rate curve counted the two steps: after all 8 it has arrived at --lr-final
    assert re.search(r"epoch  2 \|.*\| lr 2\.0e-04", text), text
    history = json.load(open(os.path.join(out, "history.json")))
    assert [h["skipped_steps"] for h in history[1:]] == [2, 0]
    assert all(math.isfinite(h["train"]) and math.isfinite(h["val_real"]) for h in history[1:])
    assert set(history[1]["window_peak"]) == {"alpha", "beta", "k"}
    assert all(v < WINDOW_LIMIT for v in history[1]["window_peak"].values())
    assert all(LOG_SD_FLOOR < h["log_sd_low"] < 0 for h in history[1:])
    for which in ("best", "last"):                                         # what was saved is a model, not NaN
        assert all(bool(torch.isfinite(t).all()) for t in load_state(os.path.join(out, which, "model.pt")).values())
        assert all(bool(torch.isfinite(t).all()) for t in lora.load(os.path.join(out, which, "adapter.pt"))["tensors"].values())
    steps = [json.loads(line) for line in open(os.path.join(out, "steps.jsonl"))]
    assert [s["step"] for s in steps] == list(range(1, 9)) and [s["epoch"] for s in steps] == [1] * 4 + [2] * 4
    assert [math.isnan(s["grad_norm"]) for s in steps] == [False, True, True] + [False] * 5
    assert all(set(s["window"]) == {"alpha", "beta", "k"} and math.isfinite(s["log_sd_low"]) for s in steps)


@pytest.mark.skipif(not have_data(), reason="needs data_cache and artifacts/base")
def test_training_stops_when_no_step_is_a_number_any_more(tmp_path, monkeypatch, capsys):
    from hw import progress, train
    from hw.model import load_state

    monkeypatch.chdir(ROOT)
    monkeypatch.setattr(train, "BAD_STEPS", 3)
    out = str(tmp_path / "run")
    break_steps(monkeypatch, lambda n: n >= 6)                             # the second epoch never recovers
    with pytest.raises(train.TrainingStopped) as stop:
        train.main(small_run(tmp_path, out, "--epochs", "3"))
    assert "3 steps in a row" in str(stop.value) and "last complete epoch" in str(stop.value)
    # an ordinary error: the driver (scripts/retrain.py) reports it as a failed run and stores the checkpoint
    assert isinstance(stop.value, Exception)
    assert "keine gültigen Zahlen" in progress.german_message(stop.value)
    history = json.load(open(os.path.join(out, "history.json")))
    assert [h["epoch"] for h in history] == [0, 1]                         # the broken epoch was never written
    assert all(bool(torch.isfinite(t).all()) for t in load_state(os.path.join(out, "last", "model.pt")).values())


@pytest.mark.skipif(not have_data(), reason="needs data_cache and artifacts/base")
def test_a_run_that_breaks_in_its_first_epoch_says_that_nothing_was_saved(tmp_path, monkeypatch, recwarn):
    from hw import train

    monkeypatch.chdir(ROOT)
    monkeypatch.setattr(train, "BAD_STEPS", 2)
    out = str(tmp_path / "run")
    break_steps(monkeypatch, lambda n: True)                               # from the very first step
    with pytest.raises(train.TrainingStopped) as stop:
        train.main(small_run(tmp_path, out, "--epochs", "2"))
    assert "Nothing was saved" in str(stop.value) or "nothing was saved" in str(stop.value)
    assert not os.path.exists(os.path.join(out, "last"))
    assert not [w for w in recwarn.list if "lr_scheduler.step()" in str(w.message)]


def test_a_score_that_is_not_a_number_is_only_kept_without_held_out_lines():
    from hw.train import keeps

    nan, inf = float("nan"), float("inf")
    assert keeps(-3.0, inf, False) and keeps(-3.1, -3.0, False) and not keeps(-2.9, -3.0, False)
    assert not keeps(nan, inf, False) and not keeps(nan, -3.0, False)      # held-out lines: NaN means broken
    assert keeps(nan, inf, True)                                           # nothing held out: the newest epoch
    assert not keeps(inf, inf, False)


def test_the_logged_extremes_keep_a_value_that_is_not_a_number():
    from hw.train import larger, smaller

    nan = float("nan")
    assert larger(None, 2.0) == 2.0 and larger(2.0, 3.0) == 3.0 and larger(3.0, 2.0) == 3.0
    assert math.isnan(larger(2.0, nan)) and math.isnan(larger(nan, 2.0)) and math.isnan(larger(None, nan))
    assert smaller(None, 2.0) == 2.0 and smaller(2.0, 3.0) == 2.0 and smaller(3.0, 2.0) == 2.0
    assert math.isnan(smaller(2.0, nan)) and math.isnan(smaller(nan, 2.0)) and math.isnan(smaller(None, nan))


# ------------------------------------------------ how the sampling bias acts (hw/model.py: BIAS_MODES)
def test_bias_mode_both_is_the_sampling_as_before_and_spread_differs():
    """"both" draws exactly what the plain call draws; "spread" draws the same
    random numbers but leaves the mixture weights as predicted; at bias 0 the
    two are the same."""
    model = tiny()
    _, tokens, lengths = batch(b=2)
    draw = lambda **kw: model.sample(tokens, lengths, max_steps=30, generator=torch.Generator().manual_seed(3), **kw)[0]
    plain, both, spread = draw(bias=0.8), draw(bias=0.8, bias_mode="both"), draw(bias=0.8, bias_mode="spread")
    assert all(torch.equal(a, b) for a, b in zip(plain, both))
    assert not all(a.shape == b.shape and torch.equal(a, b) for a, b in zip(plain, spread))
    assert all(torch.equal(a, b) for a, b in zip(draw(bias=0.0), draw(bias=0.0, bias_mode="spread")))
    with pytest.raises(ValueError):
        draw(bias=0.8, bias_mode="weights")


def test_bias_mode_spread_keeps_the_mixture_weights(monkeypatch):
    """With "spread" the component is drawn from softmax(pi_logit) itself."""
    model = tiny()
    _, tokens, lengths = batch(b=1)
    seen = []
    inner = torch.multinomial
    monkeypatch.setattr(torch, "multinomial", lambda p, n, generator=None: (seen.append(p.clone()), inner(p, n, generator=generator))[1])
    heads = []
    hook = model.mixture.register_forward_hook(lambda m, i, o: heads.append(o.pi_logit.detach().clone()))
    model.sample(tokens, lengths, bias=1.0, max_steps=4, generator=torch.Generator().manual_seed(0), bias_mode="spread")
    hook.remove()
    assert seen and all(torch.allclose(p, torch.softmax(h, dim=-1)) for p, h in zip(seen, heads))
