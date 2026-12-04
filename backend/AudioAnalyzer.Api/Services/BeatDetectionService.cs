using NAudio.Wave;
using NAudio.Dsp;
using AudioAnalyzer.Api.Models;

namespace AudioAnalyzer.Api.Services;

public class BeatDetectionService
{
    private const int FftLength = 1024;
    private const double BeatThreshold = 1.5;
    
    public List<double> DetectBeats(float[] audioSamples, int sampleRate)
    {
        var beats = new List<double>();
        var hopSize = FftLength / 2;
        var spectralFlux = CalculateSpectralFlux(audioSamples, sampleRate, hopSize);
        
        // Find peaks in spectral flux
        var threshold = CalculateAdaptiveThreshold(spectralFlux);
        
        for (int i = 1; i < spectralFlux.Length - 1; i++)
        {
            if (spectralFlux[i] > threshold[i] && 
                spectralFlux[i] > spectralFlux[i - 1] && 
                spectralFlux[i] > spectralFlux[i + 1])
            {
                var timeInSeconds = (i * hopSize) / (double)sampleRate;
                beats.Add(timeInSeconds);
            }
        }
        
        return beats;
    }
    
    private const int OnsetFftLength = 2048;
    private const int OnsetHop = 512;
    private const double MinOnsetSeparationSeconds = 0.06;

    /// <summary>
    /// Note-level onset detection: log-compressed spectral flux with a median threshold, so soft notes inside a fast
    /// run are not hidden by their louder neighbours. Each kept onset also gets a pitch and a pitch confidence (post-onset
    /// harmonic summation, see <see cref="EstimatePitch"/>) and its per-band strengths.
    /// </summary>
    public List<Onset> DetectOnsets(float[] audioSamples, int sampleRate)
    {
        var onsets = new List<Onset>();
        var frameCount = (audioSamples.Length - OnsetFftLength) / OnsetHop + 1;
        if (frameCount < 8) return onsets;

        var binHz = sampleRate / (double)OnsetFftLength;
        var nyquistBin = OnsetFftLength / 2 - 1;
        var maxBin = Math.Min(nyquistBin, (int)(5000 / binHz));

        // Band split for the per-band onset strengths: bin b belongs to [lo, hi) Hz when lo <= b * binHz < hi.
        // The high band reaches 8 kHz, past the broadband 5 kHz limit, so the log spectrum is kept up to bandMaxBin.
        var bassStartBin = Math.Max(1, (int)Math.Ceiling(BassLowHz / binHz));
        var midStartBin = (int)Math.Ceiling(BassHighHz / binHz);
        var highStartBin = (int)Math.Ceiling(MidHighHz / binHz);
        var bandMaxBin = Math.Max(maxBin, Math.Min(nyquistBin, (int)Math.Ceiling(HighHighHz / binHz) - 1));

        var mags = new float[maxBin + 1];
        var flux = new double[frameCount];
        var bassFlux = new double[frameCount];
        var midFlux = new double[frameCount];
        var highFlux = new double[frameCount];
        var logSpectrum = new double[bandMaxBin + 1];
        var previousLogSpectrum = new double[bandMaxBin + 1];
        var buffer = new Complex[OnsetFftLength];

        for (var frame = 0; frame < frameCount; frame++)
        {
            var offset = frame * OnsetHop;
            for (var i = 0; i < OnsetFftLength; i++)
            {
                var window = 0.5 * (1 - Math.Cos(2 * Math.PI * i / OnsetFftLength));
                buffer[i].X = (float)(audioSamples[offset + i] * window);
                buffer[i].Y = 0;
            }
            FastFourierTransform.FFT(true, (int)Math.Log2(OnsetFftLength), buffer);

            for (var bin = 0; bin <= maxBin; bin++)
            {
                mags[bin] = (float)Math.Sqrt(buffer[bin].X * buffer[bin].X + buffer[bin].Y * buffer[bin].Y);
            }

            // One log per bin per frame; the previous frame's log spectrum is kept instead of recomputed.
            for (var bin = 1; bin <= bandMaxBin; bin++)
            {
                var magnitude = bin <= maxBin
                    ? mags[bin]
                    : (float)Math.Sqrt(buffer[bin].X * buffer[bin].X + buffer[bin].Y * buffer[bin].Y);
                logSpectrum[bin] = Math.Log(1 + 100 * magnitude);
            }

            if (frame > 0)
            {
                // Broadband flux sums bins 1..maxBin in the original order, so Strength and the onset set are unchanged.
                double sum = 0.0, bass = 0.0, mid = 0.0, high = 0.0;
                for (var bin = 1; bin <= bandMaxBin; bin++)
                {
                    var rise = logSpectrum[bin] - previousLogSpectrum[bin];
                    if (rise <= 0) continue;
                    if (bin <= maxBin) sum += rise;
                    if (bin < bassStartBin) continue;
                    if (bin < midStartBin) bass += rise;
                    else if (bin < highStartBin) mid += rise;
                    else high += rise;
                }
                flux[frame] = sum;
                bassFlux[frame] = bass;
                midFlux[frame] = mid;
                highFlux[frame] = high;
            }

            (logSpectrum, previousLogSpectrum) = (previousLogSpectrum, logSpectrum);
        }

        var bassStrength = NormaliseBandFlux(bassFlux, sampleRate);
        var midStrength = NormaliseBandFlux(midFlux, sampleRate);
        var highStrength = NormaliseBandFlux(highFlux, sampleRate);

        var sorted = flux.OrderBy(v => v).ToArray();
        var reference = sorted[(int)(sorted.Length * 0.95)];
        if (reference <= 0) return onsets;
        var delta = reference * 0.12;

        const int medianRadius = 20; // about 0.23 s each side
        const int peakRadius = 3;
        var strengths = new List<(int frame, double flux)>();
        var window2 = new double[medianRadius * 2 + 1];
        for (var i = peakRadius; i < frameCount - peakRadius; i++)
        {
            var count = 0;
            for (var j = Math.Max(0, i - medianRadius); j <= Math.Min(frameCount - 1, i + medianRadius); j++)
            {
                window2[count++] = flux[j];
            }
            Array.Sort(window2, 0, count);
            var median = window2[count / 2];
            if (flux[i] <= median + delta) continue;

            var isPeak = true;
            for (var j = i - peakRadius; j <= i + peakRadius; j++)
            {
                if (j != i && flux[j] > flux[i]) { isPeak = false; break; }
            }
            if (isPeak) strengths.Add((i, flux[i]));
        }

        var peak = strengths.Count > 0 ? strengths.Max(s => s.flux) : 1.0;
        var keptFrames = new List<int>();
        var minGapFrames = (int)Math.Ceiling(MinOnsetSeparationSeconds * sampleRate / OnsetHop);
        var lastFrame = -minGapFrames;
        foreach (var (frame, value) in strengths)
        {
            if (frame - lastFrame < minGapFrames && onsets.Count > 0)
            {
                // keep the stronger of two onsets that are too close together
                if (value > onsets[^1].Strength / 100.0 * peak)
                {
                    onsets.RemoveAt(onsets.Count - 1);
                    keptFrames.RemoveAt(keptFrames.Count - 1);
                }
                else
                {
                    continue;
                }
            }
            onsets.Add(new Onset
            {
                Time = Math.Round((frame * OnsetHop + OnsetFftLength / 2.0) / sampleRate, 3),
                Strength = (int)Math.Round(Math.Min(1.0, value / peak) * 100),
                BassStrength = (int)Math.Round(bassStrength[frame]),
                MidStrength = (int)Math.Round(midStrength[frame]),
                HighStrength = (int)Math.Round(highStrength[frame])
            });
            keptFrames.Add(frame);
            lastFrame = frame;
        }

        // Pitch is estimated once the onset set is final, so an onset replaced by a stronger neighbour inside the minimum gap never pays for an FFT.
        var pitchWorkspace = new PitchWorkspace();
        for (var i = 0; i < onsets.Count; i++)
        {
            var onsetCenterSample = keptFrames[i] * OnsetHop + OnsetFftLength / 2;
            var (pitchHz, pitchConfidence) = EstimatePitch(audioSamples, onsetCenterSample, sampleRate, pitchWorkspace);
            onsets[i].PitchHz = pitchHz;
            onsets[i].PitchConfidence = pitchConfidence;
        }

        return onsets;
    }

    // Band split points (Hz) for Onset.BassStrength / MidStrength / HighStrength.
    private const double BassLowHz = 20;
    private const double BassHighHz = 250;
    private const double MidHighHz = 2000;
    private const double HighHighHz = 8000;

    // Local adaptive normalisation of a band's flux.
    private const double BandLocalRadiusSeconds = 2.0;  // 2 s each side (4 s window), scaled by sample rate
    private const int BandLocalGridFrames = 16;         // the local percentile is computed every 16 frames and interpolated
    private const double BandLocalPercentile = 0.90;
    private const double BandGlobalFloorFraction = 0.35; // local floor never drops below 35% of the band's song-wide p95
    private const double BandSaturation = 2.0;          // flux of 2x the local floor scores 100

    /// <summary>
    /// Scales one band's flux to 0-100 against a moving local floor: the 90th percentile of the band's own flux in a
    /// 4 s window (sampled every 16 frames and interpolated), but never below 35% of the band's song-wide 95th
    /// percentile. That guard keeps cross-band comparisons honest: log flux is tiny in a band that is silent (bass
    /// under a bell intro), and a purely local floor would scale that noise up to the same 0-100 range as the bells
    /// (measured on Carol of the Bells: with a 10% guard the intro bass averaged 63 against 81 for mid).
    /// </summary>
    private static double[] NormaliseBandFlux(double[] flux, int sampleRate)
    {
        var count = flux.Length;
        var result = new double[count];
        var sorted = (double[])flux.Clone();
        Array.Sort(sorted);
        var globalReference = sorted[(int)(sorted.Length * 0.95)];
        if (globalReference <= 0) return result;
        var globalFloor = globalReference * BandGlobalFloorFraction;

        var radiusFrames = Math.Max(16, (int)Math.Round(BandLocalRadiusSeconds * sampleRate / OnsetHop));
        var gridCount = (count - 1) / BandLocalGridFrames + 2;
        var floors = new double[gridCount];
        var scratch = new double[radiusFrames * 2 + 1];
        for (var g = 0; g < gridCount; g++)
        {
            var center = Math.Min(count - 1, g * BandLocalGridFrames);
            var from = Math.Max(0, center - radiusFrames);
            var to = Math.Min(count - 1, center + radiusFrames);
            var n = to - from + 1;
            Array.Copy(flux, from, scratch, 0, n);
            Array.Sort(scratch, 0, n);
            floors[g] = Math.Max(scratch[(int)((n - 1) * BandLocalPercentile)], globalFloor);
        }

        for (var i = 0; i < count; i++)
        {
            var position = i / (double)BandLocalGridFrames;
            var g0 = (int)position;
            var floor = floors[g0] + (floors[g0 + 1] - floors[g0]) * (position - g0);
            result[i] = Math.Min(100.0, 100.0 * flux[i] / (floor * BandSaturation));
        }
        return result;
    }

    // Post-onset pitch estimation parameters: 4096-sample Hann window (~93 ms at 44.1 kHz) zero-padded to an 8192-point
    // FFT (5.38 Hz/bin) starting 35 ms past the onset center so the attack transient and decaying prior note have settled.
    private const int PitchWindowLength = 4096;
    private const int PitchFftLength = 8192;
    private const int PitchFftLog2 = 13; // log2(8192)
    private const double PitchAttackOffsetSeconds = 0.035;
    private const double PitchMinHz = 80.0;
    private const double PitchMaxHz = 1600.0;

    private sealed class PitchWorkspace
    {
        public readonly Complex[] Buffer = new Complex[PitchFftLength];
        public readonly double[] HannWindow = new double[PitchWindowLength];
        public readonly double[] Magnitudes = new double[PitchFftLength / 2];
        public readonly double[] Scores = new double[PitchFftLength / 2];
        public readonly double[] SortedScores = new double[PitchFftLength / 2];

        public PitchWorkspace()
        {
            for (var i = 0; i < PitchWindowLength; i++)
            {
                HannWindow[i] = 0.5 * (1 - Math.Cos(2 * Math.PI * i / PitchWindowLength));
            }
        }
    }

    /// <summary>
    /// High-resolution post-onset harmonic summation between 80 Hz and 1.6 kHz with subharmonic octave promotion and
    /// parabolic interpolation on the harmonic score. Returns (pitchHz, confidence in [0, 1]).
    /// </summary>
    private static (double pitchHz, double confidence) EstimatePitch(
        float[] audioSamples,
        int onsetCenterSample,
        int sampleRate,
        PitchWorkspace workspace)
    {
        if (audioSamples.Length == 0 || sampleRate <= 0) return (0, 0);

        var startSample = Math.Clamp(
            onsetCenterSample + (int)Math.Round(PitchAttackOffsetSeconds * sampleRate),
            0,
            audioSamples.Length - 1);
        var copyLength = Math.Min(PitchWindowLength, audioSamples.Length - startSample);
        if (copyLength < 256) return (0, 0);

        var buffer = workspace.Buffer;
        var hann = workspace.HannWindow;
        var sumSq = 0.0;
        // A window cut short by the end of the file gets a Hann taper of its own length (the full-length window would
        // leave the last samples at full weight and smear the spectrum with a hard edge).
        var truncated = copyLength < PitchWindowLength;
        for (var i = 0; i < copyLength; i++)
        {
            var sample = audioSamples[startSample + i];
            sumSq += sample * sample;
            var weight = truncated ? 0.5 * (1 - Math.Cos(2 * Math.PI * i / copyLength)) : hann[i];
            buffer[i].X = (float)(sample * weight);
            buffer[i].Y = 0;
        }
        if (Math.Sqrt(sumSq / copyLength) < 1e-5) return (0, 0);

        for (var i = copyLength; i < PitchFftLength; i++)
        {
            buffer[i].X = 0;
            buffer[i].Y = 0;
        }

        FastFourierTransform.FFT(true, PitchFftLog2, buffer);

        var binHz = sampleRate / (double)PitchFftLength;
        var nyquistBin = PitchFftLength / 2 - 1;
        var low = Math.Max(2, (int)Math.Ceiling(PitchMinHz / binHz));
        var high = Math.Min(nyquistBin - 1, (int)Math.Ceiling(PitchMaxHz / binHz));
        if (high <= low) return (0, 0);

        var maxHarmonicBin = Math.Min(nyquistBin, (high + 1) * 4);
        var mags = workspace.Magnitudes;
        for (var bin = 0; bin <= maxHarmonicBin; bin++)
        {
            mags[bin] = Math.Sqrt(buffer[bin].X * buffer[bin].X + buffer[bin].Y * buffer[bin].Y);
        }

        var scores = workspace.Scores;
        var bestBin = 0;
        var bestScore = 0.0;
        for (var bin = low - 1; bin <= high + 1; bin++)
        {
            var score = mags[bin];
            var b2 = bin * 2;
            if (b2 <= maxHarmonicBin) score += 0.60 * mags[b2];
            var b3 = bin * 3;
            if (b3 <= maxHarmonicBin) score += 0.40 * mags[b3];
            var b4 = bin * 4;
            if (b4 <= maxHarmonicBin) score += 0.25 * mags[b4];
            scores[bin] = score;

            if (bin >= low && bin <= high && score > bestScore)
            {
                bestScore = score;
                bestBin = bin;
            }
        }
        if (bestBin == 0 || bestScore <= 0) return (0, 0);

        // Guard against picking a phantom subharmonic when the real fundamental is an octave above.
        if (bestBin * 2 <= high &&
            mags[bestBin] < 0.25 * mags[bestBin * 2] &&
            scores[bestBin * 2] > 0.60 * bestScore)
        {
            bestBin *= 2;
            bestScore = scores[bestBin];
        }

        // Parabolic peak interpolation on the harmonic score itself (concave peaks only).
        var a = scores[bestBin - 1];
        var b = scores[bestBin];
        var c = scores[bestBin + 1];
        var denominator = a - 2 * b + c;
        var shift = denominator < -1e-12 ? Math.Clamp(0.5 * (a - c) / denominator, -0.5, 0.5) : 0.0;
        var pitchHz = Math.Round((bestBin + shift) * binHz, 1);

        var scoreCount = high - low + 1;
        Array.Copy(scores, low, workspace.SortedScores, 0, scoreCount);
        Array.Sort(workspace.SortedScores, 0, scoreCount);
        var medianScore = workspace.SortedScores[scoreCount / 2];
        var prominence = medianScore > 1e-12 ? bestScore / medianScore : 0.0;
        var confidence = Math.Round(Math.Clamp((prominence - 3.0) / (prominence + 12.0), 0.0, 1.0), 3);

        return (pitchHz, confidence);
    }

    /// <summary>
    /// Tempo from the onsets: autocorrelate a strength-weighted onset train between 80 and 180 BPM and let the
    /// double-length lag vote too, so a song of steady eighth notes reports its beat, not its note rate.
    /// </summary>
    public int DetectTempo(List<Onset> onsets, double duration)
    {
        if (onsets.Count < 8 || duration <= 0) return 0;
        const double bin = 0.01;
        var length = (int)(duration / bin) + 1;
        var train = new double[length];
        foreach (var onset in onsets)
        {
            var index = (int)(onset.Time / bin);
            if (index >= 0 && index < length) train[index] += onset.Strength;
        }

        double Autocorrelation(int lag)
        {
            var sum = 0.0;
            for (var i = 0; i + lag < length; i++)
            {
                if (train[i] == 0) continue;
                // tolerate +-20 ms of timing wobble
                sum += train[i] * (train[i + lag] + 0.5 * (i + lag + 2 < length ? train[i + lag + 2] : 0) + 0.5 * (i + lag - 2 >= 0 ? train[i + lag - 2] : 0));
            }
            return sum;
        }

        var bestBpm = 0;
        var bestScore = 0.0;
        for (var bpm = 80; bpm <= 180; bpm++)
        {
            var lag = (int)Math.Round(60.0 / bpm / bin);
            if (lag * 2 + 2 >= length) continue;
            var score = Autocorrelation(lag) + 0.5 * Autocorrelation(lag * 2);
            if (score > bestScore)
            {
                bestScore = score;
                bestBpm = bpm;
            }
        }
        return bestBpm;
    }

    public int DetectBpm(List<double> beats, double duration)
    {
        if (beats.Count < 2)
            return 120; // Default BPM
        
        var intervals = new List<double>();
        for (int i = 1; i < beats.Count; i++)
        {
            intervals.Add(beats[i] - beats[i - 1]);
        }
        
        // Calculate median interval
        intervals.Sort();
        var medianInterval = intervals[intervals.Count / 2];
        
        // Convert to BPM
        var bpm = 60.0 / medianInterval;
        
        // Clamp to reasonable range
        while (bpm < 60) bpm *= 2;
        while (bpm > 180) bpm /= 2;
        
        return (int)Math.Round(bpm);
    }
    
    private double[] CalculateSpectralFlux(float[] audioSamples, int sampleRate, int hopSize)
    {
        var numFrames = (audioSamples.Length - FftLength) / hopSize + 1;
        var spectralFlux = new double[numFrames];
        var previousMagnitudes = new double[FftLength / 2];
        
        for (int frame = 0; frame < numFrames; frame++)
        {
            var offset = frame * hopSize;
            var fftBuffer = new Complex[FftLength];
            
            // Apply Hann window and prepare FFT buffer
            for (int i = 0; i < FftLength; i++)
            {
                if (offset + i < audioSamples.Length)
                {
                    var window = 0.5 * (1 - Math.Cos(2 * Math.PI * i / FftLength));
                    fftBuffer[i].X = (float)(audioSamples[offset + i] * window);
                    fftBuffer[i].Y = 0;
                }
            }
            
            // Perform FFT
            FastFourierTransform.FFT(true, (int)Math.Log2(FftLength), fftBuffer);
            
            // Calculate magnitudes and spectral flux
            double flux = 0;
            for (int i = 0; i < FftLength / 2; i++)
            {
                var magnitude = Math.Sqrt(fftBuffer[i].X * fftBuffer[i].X + fftBuffer[i].Y * fftBuffer[i].Y);
                var diff = magnitude - previousMagnitudes[i];
                flux += diff > 0 ? diff : 0;
                previousMagnitudes[i] = magnitude;
            }
            
            spectralFlux[frame] = flux;
        }
        
        return spectralFlux;
    }
    
    private double[] CalculateAdaptiveThreshold(double[] spectralFlux)
    {
        var threshold = new double[spectralFlux.Length];
        var windowSize = 10;
        
        for (int i = 0; i < spectralFlux.Length; i++)
        {
            var start = Math.Max(0, i - windowSize);
            var end = Math.Min(spectralFlux.Length, i + windowSize);
            
            var sum = 0.0;
            for (int j = start; j < end; j++)
            {
                sum += spectralFlux[j];
            }
            
            var mean = sum / (end - start);
            threshold[i] = mean * BeatThreshold;
        }
        
        return threshold;
    }
}

