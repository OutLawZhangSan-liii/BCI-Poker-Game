"""SSVEP filter design and shared forward/reverse window processing."""
import numpy as np
from scipy import optimize, signal


def design(fs, *, bidirectional=False):
    if fs <= 104:
        raise ValueError("Sampling rate must exceed 104 Hz for the 48–52 Hz notch")
    # Fix the zero at exactly 50 Hz and both half-power edges at 48 and 52 Hz.
    # A standard Q=12.5 notch fixes bandwidth, but shifts the individual edges.
    cosine = np.cos(2 * np.pi * 50 / fs)
    def coefficients(poles):
        denominator = np.r_[1., poles]
        numerator = denominator.sum() / (2 - 2*cosine) * np.array([1., -2*cosine, 1.])
        return numerator, denominator

    target_power = 2**-.5 if bidirectional else .5
    def edge_error(poles):
        b, a = coefficients(poles)
        return abs(signal.freqz(b, a, worN=[48., 52.], fs=fs)[1])**2 - target_power

    initial = signal.iirnotch(50, 12.5, fs=fs)[1][1:]
    poles = optimize.root(edge_error, initial, tol=1e-12).x
    b, a = coefficients(poles)
    if np.max(abs(edge_error(poles))) > 1e-7 or np.max(abs(np.roots(a))) >= 1:
        raise ValueError("Could not design stable notch at device sampling rate")
    notch = np.array([np.r_[b, a]])
    def band(low):
        edges = [low, 32.]
        def butter(cutoffs):
            return signal.butter(4, cutoffs, fs=fs, btype="bandpass", output="sos")
        if not bidirectional:
            return butter(edges)
        # Fit the final forward/reverse cascade, including attenuation from the notch.
        def error(cutoffs):
            sos = np.vstack((notch, butter(cutoffs)))
            return abs(signal.sosfreqz(sos, worN=edges, fs=fs)[1])**2 - target_power
        fit = optimize.least_squares(error, edges, bounds=([.01, 32.], [low, fs/2-.01]),
                                     gtol=1e-14, ftol=1e-14, xtol=1e-14)
        if np.max(abs(error(fit.x))) > 1e-7:
            raise ValueError("Could not design zero-phase passband at device sampling rate")
        return butter(fit.x)
    broad, harmonic = band(6.), band(14.)
    return notch, broad, harmonic


def zero_phase_cascades(fs):
    notch, *bands = design(fs, bidirectional=True)
    return [np.vstack((notch, band)) for band in bands]


def zero_phase_window(raw, cascades, left_context, length):
    """Filter the entire real context, then return only the effective EEG window."""
    centered = raw - raw[0]
    return [signal.sosfiltfilt(sos, centered, axis=0, padtype="odd")[left_context:left_context + length]
            for sos in cascades]
