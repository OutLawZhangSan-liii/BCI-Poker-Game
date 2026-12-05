"""Canonical correlation scores for aligned time-by-channel windows."""
import numpy as np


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
