import { SSTV_MODES, SSTVMode, SAMPLE_RATE } from './constants';
import { SyncDetector, SyncPulseWidth } from './sync-detector';
import { Robot36LineDecoder, DecodedLine as Robot36DecodedLine } from './robot36-line-decoder';
import { Robot72LineDecoder, DecodedLine as Robot72DecodedLine } from './robot72-line-decoder';
import { PD120LineDecoder, DecodedLine as PD120DecodedLine } from './pd120-line-decoder';
import { PD160LineDecoder, DecodedLine as PD160DecodedLine } from './pd160-line-decoder';
import { PD180LineDecoder, DecodedLine as PD180DecodedLine } from './pd180-line-decoder';
import { ScottieS1LineDecoder, DecodedLine as ScottieS1DecodedLine } from './scottie-s1-line-decoder';
import { ScottieS2LineDecoder, DecodedLine as ScottieS2DecodedLine } from './scottie-s2-line-decoder';

type LineDecoder = Robot36LineDecoder | Robot72LineDecoder | PD120LineDecoder | PD160LineDecoder | PD180LineDecoder | ScottieS1LineDecoder | ScottieS2LineDecoder;
type DecodedLine = Robot36DecodedLine | Robot72DecodedLine | PD120DecodedLine | PD160DecodedLine | PD180DecodedLine | ScottieS1DecodedLine | ScottieS2DecodedLine;

export enum DecoderState {
  IDLE = 'IDLE',
  DECODING_IMAGE = 'DECODING_IMAGE',
}

export interface DecoderStats {
  state: DecoderState;
  mode: string | null;
  currentLine: number;
  totalLines: number;
  progress: number;
  frequency: number;
  signalStrength: number; // 0-100 percentage
  snr: number | null; // Signal-to-Noise Ratio in dB (null if not available)
}

/**
 * Allowed deviation of the measured sync-pulse spacing from the mode's nominal
 * line duration. Spacing outside [1-TOL, 1+TOL] means sync was lost (a pulse
 * was missed or a spurious one was detected), so the line must be discarded
 * instead of feeding a wrong-length sample window to the line decoder.
 */
const SYNC_SPACING_TOLERANCE = 0.25;

/**
 * Main SSTV Decoder using sync detection and line-based processing
 * Architecture: Buffer audio → Detect sync pulses → Decode complete lines
 */
export class SSTVDecoder {
  private mode: SSTVMode;
  private modeName: keyof typeof SSTV_MODES;
  private state: DecoderState = DecoderState.IDLE;
  private imageData: Uint8ClampedArray;
  private currentLine: number = 0;
  private sampleRate: number;

  // Audio buffer (7 seconds max for line + safety margin)
  private audioBuffer: Float32Array;
  private demodulatedBuffer: Float32Array; // FM demodulated + compensated values
  private bufferWritePos: number = 0;
  private bufferSize: number;
  // Number of samples written into the circular buffers since the last
  // reset/mode switch. Used to guarantee no pre-reset sample can be read back
  // when the first post-reset sync pair spans old circular-buffer contents.
  private samplesWritten: number = 0;

  // Sync detection
  private syncDetector: SyncDetector;
  private lineDecoder: LineDecoder;

  // Line boundaries detected by sync pulses
  private lastSyncPos: number = -1;
  private lastSyncWidth: SyncPulseWidth | null = null;

  // Frequency calibration
  private frequencyOffset: number = 0;

  // Signal strength tracking
  private signalStrength: number = 0;

  // Sample counter for periodic logging
  private sampleCounter: number = 0;
  private lastLogTime: number = 0;
  private absoluteSamplePosition: number = 0;

  /**
   * Verbose diagnostic logging. The per-line console output is expensive on
   * the audio processing path, so it is opt-in via this flag.
   */
  public debugLogging: boolean = false;

  constructor(sampleRate: number = SAMPLE_RATE, modeName: keyof typeof SSTV_MODES = 'ROBOT36') {
    this.sampleRate = sampleRate;
    this.modeName = modeName;
    this.mode = SSTV_MODES[modeName];

    // Buffer size: 7 seconds (max line ~752ms for PD180 + safety margin)
    this.bufferSize = Math.floor(sampleRate * 7);
    this.audioBuffer = new Float32Array(this.bufferSize);
    this.demodulatedBuffer = new Float32Array(this.bufferSize);

    this.imageData = this.createImageBuffer();
    this.syncDetector = new SyncDetector(sampleRate);
    this.lineDecoder = this.createLineDecoder(modeName, sampleRate);
  }

  /**
   * Build the mode-specific line decoder. A fresh instance is required on
   * every mode switch because decoders carry mode-specific state (e.g. the
   * Robot36 staged even line) and mode-specific sample timing.
   */
  private createLineDecoder(modeName: keyof typeof SSTV_MODES, sampleRate: number): LineDecoder {
    switch (modeName) {
      case 'ROBOT36':
        return new Robot36LineDecoder(sampleRate);
      case 'ROBOT72':
        return new Robot72LineDecoder(sampleRate);
      case 'SCOTTIE_S1':
        return new ScottieS1LineDecoder(sampleRate);
      case 'SCOTTIE_S2':
        return new ScottieS2LineDecoder(sampleRate);
      case 'PD120':
        return new PD120LineDecoder(sampleRate);
      case 'PD160':
        return new PD160LineDecoder(sampleRate);
      case 'PD180':
        return new PD180LineDecoder(sampleRate);
      default:
        // Default to PD120 for unknown modes
        return new PD120LineDecoder(sampleRate);
    }
  }

  /**
   * Allocate a black image buffer matching the current mode dimensions.
   */
  private createImageBuffer(): Uint8ClampedArray {
    const imageData = new Uint8ClampedArray(this.mode.width * this.mode.height * 4);
    for (let i = 0; i < imageData.length; i += 4) {
      imageData[i] = 0;       // R
      imageData[i + 1] = 0;   // G
      imageData[i + 2] = 0;   // B
      imageData[i + 3] = 255; // A
    }
    return imageData;
  }

  /**
   * Reset every piece of per-session state: circular buffers, sync tracking,
   * line cursor and the mode-specific line decoder.
   */
  private resetBufferState(): void {
    this.currentLine = 0;
    this.bufferWritePos = 0;
    this.samplesWritten = 0;
    this.lastSyncPos = -1;
    this.lastSyncWidth = null;
    this.frequencyOffset = 0;
    this.sampleCounter = 0;
    this.lastLogTime = 0;
    this.absoluteSamplePosition = 0;

    // Both circular buffers must be cleared: demodulated samples are what the
    // line decoders actually consume, so stale values there would otherwise be
    // stitched into the first line of the new session.
    this.audioBuffer.fill(0);
    this.demodulatedBuffer.fill(0);

    this.syncDetector.reset();
    this.lineDecoder.reset();
  }

  /**
   * Switch the active SSTV mode. The line decoder, image dimensions and all
   * buffered/partial line state are rebuilt for the new mode — nothing from
   * the previous mode (decoder instance, staged even lines, image rows) may
   * survive the switch.
   */
  setMode(modeName: keyof typeof SSTV_MODES): void {
    if (modeName === this.modeName) {
      this.reset();
      return;
    }

    const wasDecoding = this.state === DecoderState.DECODING_IMAGE;

    this.modeName = modeName;
    this.mode = SSTV_MODES[modeName];
    this.imageData = this.createImageBuffer();
    this.syncDetector = new SyncDetector(this.sampleRate);
    this.lineDecoder = this.createLineDecoder(modeName, this.sampleRate);
    this.resetBufferState();

    this.state = wasDecoding ? DecoderState.DECODING_IMAGE : DecoderState.IDLE;
    console.log(`Switched SSTV mode to ${this.mode.name}`);
  }

  /**
   * Process audio samples
   */
  processSamples(samples: Float32Array): void {
    if (this.state !== DecoderState.DECODING_IMAGE) {
      // Keep the signal strength meter alive even while idle, but skip all
      // buffering and detection work.
      let sumSquares = 0;
      for (let i = 0; i < samples.length; i++) {
        sumSquares += samples[i] * samples[i];
      }
      const rms = Math.sqrt(sumSquares / samples.length);
      const currentStrength = Math.min(100, rms * 500); // More sensitive scaling
      this.signalStrength = this.signalStrength * 0.8 + currentStrength * 0.2;
      return;
    }

    this.sampleCounter += samples.length;

    // Process samples through sync detector FIRST to get demodulated values
    const demodulated = new Float32Array(samples.length);
    const result = this.syncDetector.process(samples, demodulated);

    // Store both raw audio AND demodulated samples in circular buffers while
    // accumulating the RMS energy in a single pass (no extra reduce() sweep).
    let sumSquares = 0;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      sumSquares += sample * sample;
      this.audioBuffer[this.bufferWritePos] = sample;
      this.demodulatedBuffer[this.bufferWritePos] = demodulated[i];
      this.bufferWritePos = (this.bufferWritePos + 1) % this.bufferSize;
    }
    this.samplesWritten += samples.length;

    const rms = Math.sqrt(sumSquares / samples.length);
    const currentStrength = Math.min(100, rms * 500); // More sensitive scaling
    this.signalStrength = this.signalStrength * 0.8 + currentStrength * 0.2;

    // Log periodically (every 2 seconds); gated because console I/O on every
    // audio chunk is a measurable cost during long receptions.
    const now = Date.now();
    if (this.debugLogging && now - this.lastLogTime > 2000) {
      const avgAmplitude = samples.reduce((sum, val) => sum + Math.abs(val), 0) / samples.length;
      console.log(`Processing audio: ${this.sampleCounter} samples, avgAmp=${avgAmplitude.toFixed(4)}, bufferPos=${this.bufferWritePos}`);
      this.lastLogTime = now;
    }

    if (result.detected) {
      if (this.debugLogging) {
        console.log(`🎯 Sync DETECTED! width=${result.width}, offset=${result.offset}, freqOffset=${result.frequencyOffset.toFixed(1)}Hz`);
      }

      // Calculate absolute position in buffer (where sync pulse ended)
      const syncEndPos = (this.bufferWritePos - samples.length + result.offset + this.bufferSize) % this.bufferSize;

      // Only process if this is a new sync pulse (9ms or 20ms)
      if ((result.width === SyncPulseWidth.NineMilliSeconds || result.width === SyncPulseWidth.TwentyMilliSeconds) &&
          (this.lastSyncPos === -1 || this.distanceInBuffer(this.lastSyncPos, syncEndPos) > this.sampleRate * 0.1)) {

        // Update frequency calibration
        this.frequencyOffset = result.frequencyOffset;

        // If we have a previous sync, decode the line between them
        if (this.lastSyncPos !== -1) {
          const distance = this.distanceInBuffer(this.lastSyncPos, syncEndPos);
          if (this.debugLogging) {
            console.log(`📏 Decoding line between syncs: distance=${distance} samples (${(distance/this.sampleRate*1000).toFixed(1)}ms)`);
          }

          if (!this.isSyncSpacingValid(distance)) {
            // Sync was lost: the gap between consecutive pulses does not match
            // the mode's line duration, so the window does not contain one
            // complete line. Discard it and re-anchor on this pulse instead of
            // handing a wrong-length buffer to the line decoder.
            if (this.debugLogging) {
              console.warn(`⚠️ Lost sync: pulse spacing ${(distance / this.sampleRate * 1000).toFixed(1)}ms deviates from expected ${this.mode.scanTime.toFixed(1)}ms line — discarding line`);
            }
          } else if (!this.isWindowAvailable(this.lastSyncPos, syncEndPos)) {
            // The extraction window (or its negative-timing preamble for
            // Scottie modes) reaches samples written before the most recent
            // reset/mode switch. Drop it so old samples can never be stitched
            // into the first line of a new session.
            if (this.debugLogging) {
              console.warn(`⚠️ Dropping first line: extraction window includes samples from before reset/mode switch`);
            }
          } else {
            this.decodeLine(this.lastSyncPos, syncEndPos);
          }
        }

        this.lastSyncPos = syncEndPos;
        this.lastSyncWidth = result.width;
      } else if (result.width === SyncPulseWidth.FiveMilliSeconds) {
        if (this.debugLogging) {
          console.log(`⏭️ Skipping 5ms sync (VIS code)`);
        }
      } else {
        if (this.debugLogging) {
          console.log(`⏭️ Skipping sync: too close to last`);
        }
      }
    }

    this.absoluteSamplePosition += samples.length;
  }

  /**
   * Calculate distance between two positions in circular buffer
   */
  private distanceInBuffer(start: number, end: number): number {
    if (end >= start) {
      return end - start;
    } else {
      return (this.bufferSize - start) + end;
    }
  }

  /**
   * Nominal number of samples between two consecutive line sync pulses for
   * the active mode.
   */
  private expectedLineSamples(): number {
    return (this.mode.scanTime / 1000) * this.sampleRate;
  }

  /**
   * Check whether the measured distance between two sync pulses is close
   * enough to the mode's nominal line duration to represent one full line.
   */
  private isSyncSpacingValid(distanceSamples: number): boolean {
    const expected = this.expectedLineSamples();
    const minDistance = expected * (1 - SYNC_SPACING_TOLERANCE);
    const maxDistance = expected * (1 + SYNC_SPACING_TOLERANCE);
    return distanceSamples >= minDistance && distanceSamples <= maxDistance;
  }

  /**
   * Compute the [start, length) sample window the line decoder needs for the
   * line between two sync pulses. Negative-timing modes (Scottie) begin
   * reading before the sync pulse, so the window can start earlier than
   * startPos.
   */
  private getExtractionWindow(startPos: number, endPos: number): { extractStart: number; totalSamples: number } {
    const lineLength = this.distanceInBuffer(startPos, endPos);
    const hasNegativeTiming = 'getBeginSamples' in this.lineDecoder;
    const beginOffset = hasNegativeTiming ? (this.lineDecoder as ScottieS1LineDecoder).getBeginSamples() : 0;
    const endOffset = hasNegativeTiming ? (this.lineDecoder as ScottieS1LineDecoder).getEndSamples() : lineLength;
    const totalSamples = hasNegativeTiming ? endOffset - beginOffset : lineLength;
    const extractStart = hasNegativeTiming
      ? (startPos + beginOffset + this.bufferSize) % this.bufferSize
      : startPos;
    return { extractStart, totalSamples };
  }

  /**
   * Verify that every sample in the extraction window has been written after
   * the last reset/mode switch. Two conditions must hold:
   *  - the window must not wrap into circular-buffer slots that still hold
   *    pre-reset data (distance from window start to the write head);
   *  - the session must have accumulated at least as many samples as the
   *    distance from the oldest window sample to the newest sync pulse.
   */
  private isWindowAvailable(startPos: number, endPos: number): boolean {
    const { extractStart, totalSamples } = this.getExtractionWindow(startPos, endPos);

    // Distance from the oldest sample the decoder will read to the current
    // write head. Must not exceed what has been written since reset, otherwise
    // the read would touch a slot carrying pre-reset samples.
    const oldestDistance = this.distanceInBuffer(extractStart, this.bufferWritePos);
    if (oldestDistance > this.samplesWritten) {
      return false;
    }

    // For negative-timing modes the window starts before startPos; make sure
    // the full span (oldest window sample → newest sync) exists in this session.
    const spanToSync = this.distanceInBuffer(extractStart, endPos);
    if (spanToSync > this.samplesWritten) {
      return false;
    }

    return totalSamples > 0;
  }

  /**
   * Decode a complete line between two sync pulses
   */
  private decodeLine(startPos: number, endPos: number): void {
    const lineLength = this.distanceInBuffer(startPos, endPos);

    const { extractStart, totalSamples } = this.getExtractionWindow(startPos, endPos);
    const hasNegativeTiming = 'getBeginSamples' in this.lineDecoder;
    const beginOffset = hasNegativeTiming ? (this.lineDecoder as ScottieS1LineDecoder).getBeginSamples() : 0;

    if (this.debugLogging) {
      console.log(`🔍 decodeLine: lineLength=${lineLength} samples (${(lineLength/this.sampleRate*1000).toFixed(1)}ms)`);
      console.log(`🔍 Decoder timing: totalSamples=${totalSamples}`);
    }

    // Extract DEMODULATED line samples into contiguous buffer
    const lineSamples = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      const pos = (extractStart + i) % this.bufferSize;
      lineSamples[i] = this.demodulatedBuffer[pos]; // Use demodulated, not raw audio
    }

    // Check sample quality (demodulated values should be ~±300 range after compensation)
    if (this.debugLogging) {
      const avgAmp = lineSamples.reduce((sum, val) => sum + Math.abs(val), 0) / lineSamples.length;
      let minVal = Infinity;
      let maxVal = -Infinity;
      for (let i = 0; i < lineSamples.length; i++) {
        const v = lineSamples[i];
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }
      console.log(`📊 Demodulated line: avgAmp=${avgAmp.toFixed(1)}, min=${minVal.toFixed(1)}, max=${maxVal.toFixed(1)}`);
    }

    // Decode the scan line (sync pulse is at -beginOffset for negative timing modes, 0 for others)
    const syncPulsePos = hasNegativeTiming ? -beginOffset : 0;
    const line = this.lineDecoder.decodeScanLine(lineSamples, syncPulsePos, this.frequencyOffset);

    // Copy decoded pixels to image data
    if (line && line.height > 0) {
      // height=0 for even Robot36 lines (data is staged internally),
      // height=1 for single-row modes, height=2 for Robot36 odd lines and PD modes
      const pixelsPerLine = line.width;
      const numLines = line.height;

      // Only rows that are actually written may advance the cursor. Rows
      // skipped because the image boundary was reached must not be counted,
      // otherwise the progress/cursor drifts past the real written lines.
      let writtenLines = 0;
      for (let lineIdx = 0; lineIdx < numLines; lineIdx++) {
        const targetLine = this.currentLine + lineIdx;
        if (targetLine >= this.mode.height) continue;

        for (let x = 0; x < pixelsPerLine && x < this.mode.width; x++) {
          const srcIdx = (lineIdx * pixelsPerLine + x) * 4;
          const destIdx = (targetLine * this.mode.width + x) * 4;

          this.imageData[destIdx] = line.pixels[srcIdx];       // R
          this.imageData[destIdx + 1] = line.pixels[srcIdx + 1]; // G
          this.imageData[destIdx + 2] = line.pixels[srcIdx + 2]; // B
          this.imageData[destIdx + 3] = 255; // A
        }
        writtenLines++;
      }

      this.currentLine += writtenLines;
      if (this.debugLogging) {
        console.log(`Decoded ${writtenLines} line(s), now at line ${this.currentLine}/${this.mode.height}`);
      }
    } else if (line && line.height === 0) {
      if (this.debugLogging) {
        console.log(`Stored even line for interlacing (Robot36)`);
      }
    }
  }

  /**
   * Get current image data
   */
  getImageData(): Uint8ClampedArray {
    return this.imageData;
  }

  /**
   * Get decoder statistics
   */
  getStats(): DecoderStats {
    return {
      state: this.state,
      mode: this.mode.name,
      currentLine: this.currentLine,
      totalLines: this.mode.height,
      progress: (this.currentLine / this.mode.height) * 100,
      frequency: Math.round(1900 + this.frequencyOffset), // Center frequency + offset
      signalStrength: Math.round(this.signalStrength),
      snr: null, // SNR will be calculated by the audio processor with AnalyserNode
    };
  }

  /**
   * Get image dimensions
   */
  getDimensions(): { width: number; height: number } {
    return {
      width: this.mode.width,
      height: this.mode.height,
    };
  }

  /**
   * Reset decoder. Clears all buffered samples (raw and demodulated), sync
   * tracking, the line cursor and the line decoder's internal state, so the
   * first frame after a reset cannot contain any pre-reset samples or rows.
   */
  reset(): void {
    this.resetBufferState();

    // Clear image data to black
    for (let i = 0; i < this.imageData.length; i += 4) {
      this.imageData[i] = 0;       // R
      this.imageData[i + 1] = 0;   // G
      this.imageData[i + 2] = 0;   // B
      this.imageData[i + 3] = 255; // A
    }
  }

  /**
   * Start decoding
   */
  start(): void {
    this.reset();
    this.state = DecoderState.DECODING_IMAGE;
    console.log('Starting SSTV decode with sync detection');
  }

  /**
   * Stop decoding
   */
  stop(): void {
    this.state = DecoderState.IDLE;
  }
}
