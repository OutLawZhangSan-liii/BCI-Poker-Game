"""CCA and ensemble TRCA for aligned time-by-channel windows."""
import time
import numpy as np
from scipy import linalg

def correlation(a, b):
    a, b = np.ravel(a), np.ravel(b)
    a, b = a - a.mean(), b - b.mean()
    norm = np.linalg.norm(a) * np.linalg.norm(b)
    return float(np.dot(a, b) / norm) if norm > 1e-12 else 0.

def cca_scores(data, fs, frequencies, harmonics=None):
    x = data - data.mean(axis=0)
    u, singular, _ = np.linalg.svd(x, full_matrices=False)
    ux = u[:, singular > max(1e-12, singular[0] * 1e-8)]
    if harmonics is None:
        harmonics = min(3, int(45 / max(frequencies)))
    t = np.arange(len(data)) / fs
    scores = []
    for f in frequencies:
        y = np.column_stack([fn(2*np.pi*f*h*t) for h in range(1, harmonics+1) for fn in (np.sin, np.cos)])
        y -= y.mean(axis=0)
        uy, sy, _ = np.linalg.svd(y, full_matrices=False)
        uy = uy[:, sy > max(1e-12, sy[0]*1e-8)]
        value = np.linalg.svd(ux.T @ uy, compute_uv=False)[0] if ux.shape[1] else 0.
        scores.append(float(value*value))
    return scores

def train_trca(trials, labels, count):
    """Symmetric generalized eigenproblem S w = lambda Q w, as in src/trca.m."""
    started = time.perf_counter()
    filters, templates = [], []
    for label in range(count):
        original = [x for x,y in zip(trials,labels) if y == label]
        rows = [x-x.mean(axis=0) for x in original]
        if len(rows) < 2:
            raise ValueError("TRCA needs at least two independent training trials per target")
        global_mean = np.concatenate(original,axis=0).mean(axis=0)
        q = sum((x-global_mean).T @ (x-global_mean) for x in original)
        within = sum(x.T @ x for x in rows)
        total = sum(rows)
        s = total.T @ total - within  # all i != j cross-trial terms, both directions
        ridge = max(1e-12, np.trace(q)*1e-6 / q.shape[0])
        vals, vecs = linalg.eigh((s+s.T)/2, (q+q.T)/2 + np.eye(q.shape[0])*ridge)
        w = vecs[:, -1]
        if not np.isfinite(w).all() or vals[-1] <= 0:
            raise ValueError("TRCA verification failed: no reproducible positive component")
        filters.append(w); templates.append(np.mean(original,axis=0))
    return {"filters": np.column_stack(filters), "templates": templates,
            "trainingSeconds": time.perf_counter()-started, "trainingTrials": len(trials)}

def trca_scores(data, model, ensemble=False):
    x = data
    return [correlation(x @ (model["filters"] if ensemble else model["filters"][:,i]),
                        template @ (model["filters"] if ensemble else model["filters"][:,i]))
            for i,template in enumerate(model["templates"])]
