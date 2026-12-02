"""Single-pass SSVEP filters shared by streaming, replay and the response figure."""
import numpy as np
from scipy import optimize, signal


def design(fs):
    if fs <= 104:
        raise ValueError("Sampling rate must exceed 104 Hz for the 48–52 Hz notch")
    # Fix the zero at exactly 50 Hz and both half-power edges at 48 and 52 Hz.
    # A standard Q=12.5 notch fixes bandwidth, but shifts the individual edges.
    cosine = np.cos(2 * np.pi * 50 / fs)
    def coefficients(poles):
        denominator = np.r_[1., poles]
        numerator = denominator.sum() / (2 - 2*cosine) * np.array([1., -2*cosine, 1.])
        return numerator, denominator

    def edge_error(poles):
        b, a = coefficients(poles)
        return abs(signal.freqz(b, a, worN=[48., 52.], fs=fs)[1])**2 - .5

    initial = signal.iirnotch(50, 12.5, fs=fs)[1][1:]
    poles = optimize.root(edge_error, initial, tol=1e-12).x
    b, a = coefficients(poles)
    if np.max(abs(edge_error(poles))) > 1e-7 or np.max(abs(np.roots(a))) >= 1:
        raise ValueError("Could not design stable notch at device sampling rate")
    notch = np.array([np.r_[b, a]])
    broad = signal.butter(4, [6, 32], fs=fs, btype="bandpass", output="sos")
    harmonic = signal.butter(4, [14, 32], fs=fs, btype="bandpass", output="sos")
    return notch, broad, harmonic
