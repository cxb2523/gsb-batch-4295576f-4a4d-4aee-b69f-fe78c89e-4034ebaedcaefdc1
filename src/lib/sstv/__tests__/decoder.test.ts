import { SSTVDecoder, DecoderState } from '../decoder';
import { SyncDetector, SyncPulseWidth } from '../sync-detector';
import { SSTV_MODES } from '../constants';
import { Robot36LineDecoder } from '../robot36-line-decoder';
import { PD120LineDecoder } from '../pd120-line-decoder';
import { ScottieS1LineDecoder } from '../scottie-s1-line-decoder';

/**
 * Shape of the SSTVDecoder internals the tests reach into. Accessing private
 * members goes through an `unknown` cast so the test can verify internal
 * state management without exposing it in the production API.
 */
interface DecoderInternals {
  lineDecoder: unknown;
  syncDetector: SyncDetector;
  demodulatedBuffer: Float32Array;
  bufferSize: number;
  bufferWritePos: number;
  samplesWritten: number;
  lastSyncPos: number;
}

function internals(decoder: SSTVDecoder): DecoderInternals {
  return decoder as unknown as DecoderInternals;
}

interface SyncPump {
  /** Feed one audio chunk, optionally reporting a fabricated sync pulse. */
  feed(length: number, sync?: { offset: number; width: SyncPulseWidth }): void;
  /** Remove the persistent sync-detector mock. */
  restore(): void;
}

/**
 * Install a single persistent mock on the decoder's sync detector and return
 * a pump that drives the decoder. The real DSP sync detector is deterministic
 * only for real SSTV audio, so tests stub it and exercise the decoder's
 * line/state management directly. One mock (rather than a spy per chunk)
 * keeps tests that feed hundreds of lines fast.
 */
function createSyncPump(decoder: SSTVDecoder): SyncPump {
  let nextSync: { offset: number; width: SyncPulseWidth } | undefined;

  const spy = jest.spyOn(internals(decoder).syncDetector, 'process');
  spy.mockImplementation((_samples: Float32Array, demodulated: Float32Array) => {
    demodulated.fill(0);
    return nextSync
      ? { detected: true, width: nextSync.width, offset: nextSync.offset, frequencyOffset: 0 }
      : { detected: false, width: SyncPulseWidth.None, offset: 0, frequencyOffset: 0 };
  });

  return {
    feed(length: number, sync?: { offset: number; width: SyncPulseWidth }): void {
      nextSync = sync;
      decoder.processSamples(new Float32Array(length));
      nextSync = undefined;
    },
    restore(): void {
      spy.mockRestore();
    },
  };
}

function lineSamplesFor(modeName: keyof typeof SSTV_MODES, sampleRate: number): number {
  return Math.round((SSTV_MODES[modeName].scanTime / 1000) * sampleRate);
}

/** Feed a sync pulse at the end of a chunk whose length equals the line duration. */
function feedSyncLine(
  pump: SyncPump,
  modeName: keyof typeof SSTV_MODES,
  sampleRate: number,
  width: SyncPulseWidth,
): number {
  const chunk = lineSamplesFor(modeName, sampleRate);
  pump.feed(chunk, { offset: chunk - 1, width });
  return chunk;
}

/**
 * Stub the mode-specific line decoder so tests exercise the SSTVDecoder's
 * state management without paying the cost of full pixel-level decoding.
 * `rows` is the number of image rows each scan line emits.
 */
function stubLineDecoder(
  decoder: SSTVDecoder,
  rows: number,
  width: number,
): jest.SpyInstance {
  const internal = internals(decoder) as DecoderInternals & {
    lineDecoder: { decodeScanLine: (...args: unknown[]) => unknown };
  };
  return jest
    .spyOn(internal.lineDecoder, 'decodeScanLine')
    .mockReturnValue({
      pixels: new Uint8ClampedArray(width * Math.max(1, rows) * 4),
      width,
      height: rows,
      isOddLine: false,
    });
}

describe('SSTVDecoder', () => {
  const sampleRate = 48000;

  describe('mode switching', () => {
    test('rebuilds line decoder, image dimensions and buffers when switching modes', () => {
      const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
      const internal = internals(decoder);

      expect(decoder.getDimensions()).toEqual({ width: 320, height: 240 });
      expect(internal.lineDecoder).toBeInstanceOf(Robot36LineDecoder);
      expect(decoder.getImageData()).toHaveLength(320 * 240 * 4);

      decoder.setMode('PD120');

      // New mode dimensions and a freshly allocated image buffer
      expect(decoder.getDimensions()).toEqual({ width: 640, height: 496 });
      expect(decoder.getImageData()).toHaveLength(640 * 496 * 4);

      // A mode-specific line decoder instance must be created
      expect(internal.lineDecoder).toBeInstanceOf(PD120LineDecoder);

      // All sync/buffer/line state must be rebuilt for the new mode
      expect(internal.lastSyncPos).toBe(-1);
      expect(internal.bufferWritePos).toBe(0);
      expect(internal.samplesWritten).toBe(0);
      expect(decoder.getStats().currentLine).toBe(0);
      expect(decoder.getStats().mode).toBe(SSTV_MODES.PD120.name);
    });

    test('does not carry the line cursor or partial-line state across a mode switch', () => {
      const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
      const pump = createSyncPump(decoder);
      decoder.start();

      // Produce one complete Robot36 line pair: the first sync anchors, the
      // second decodes a staged even line (height 0), the third completes the
      // pair and emits two rows.
      feedSyncLine(pump, 'ROBOT36', sampleRate, SyncPulseWidth.NineMilliSeconds);
      feedSyncLine(pump, 'ROBOT36', sampleRate, SyncPulseWidth.NineMilliSeconds);
      feedSyncLine(pump, 'ROBOT36', sampleRate, SyncPulseWidth.NineMilliSeconds);
      expect(decoder.getStats().currentLine).toBe(2);

      decoder.setMode('PD120');

      // The mode switch rebuilds the sync detector, so re-attach the pump.
      pump.restore();
      const newPump = createSyncPump(decoder);

      // Nothing from the Robot36 session may survive
      expect(decoder.getStats().currentLine).toBe(0);
      expect(decoder.getStats().progress).toBe(0);

      // First post-switch sync must only anchor, never decode against a
      // leftover Robot36 sync position.
      feedSyncLine(newPump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      expect(decoder.getStats().currentLine).toBe(0);

      // Second sync decodes one PD120 scan line = two rows
      const pdSpy = stubLineDecoder(decoder, 2, SSTV_MODES.PD120.width);
      feedSyncLine(newPump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      expect(decoder.getStats().currentLine).toBe(2);
      pdSpy.mockRestore();
      newPump.restore();
    });

    test('preserves the running state when switching while decoding', () => {
      const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
      decoder.start();
      expect(decoder.getStats().state).toBe(DecoderState.DECODING_IMAGE);

      decoder.setMode('PD120');
      expect(decoder.getStats().state).toBe(DecoderState.DECODING_IMAGE);

      const idleDecoder = new SSTVDecoder(sampleRate, 'ROBOT36');
      idleDecoder.setMode('PD120');
      expect(idleDecoder.getStats().state).toBe(DecoderState.IDLE);
    });

    test('switching to the same mode performs a full reset', () => {
      const decoder = new SSTVDecoder(sampleRate, 'PD120');
      const pump = createSyncPump(decoder);
      const spy = stubLineDecoder(decoder, 2, SSTV_MODES.PD120.width);
      decoder.start();

      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      expect(decoder.getStats().currentLine).toBe(2);

      decoder.setMode('PD120');
      expect(decoder.getStats().currentLine).toBe(0);
      expect(decoder.getDimensions()).toEqual({ width: 640, height: 496 });

      spy.mockRestore();
      pump.restore();
    });
  });

  describe('first line after reset', () => {
    test('never stitches pre-reset samples into the first new line (positive timing mode)', () => {
      const decoder = new SSTVDecoder(sampleRate, 'PD120');
      const internal = internals(decoder);
      const pump = createSyncPump(decoder);
      const lineSamples = lineSamplesFor('PD120', sampleRate);
      decoder.start();

      // Simulate a long running session that wraps well around the circular
      // buffer, then reset while the decoder is still receiving audio.
      const bufferSize = internal.bufferSize as number;
      let fed = 0;
      while (fed < bufferSize * 2) {
        pump.feed(lineSamples);
        fed += lineSamples;
      }

      decoder.reset();
      expect(internal.samplesWritten).toBe(0);
      expect(internal.lastSyncPos).toBe(-1);

      // A sync pair far closer than one line duration is rejected as lost
      // sync before any line data can be assembled.
      pump.feed(100, { offset: 99, width: SyncPulseWidth.TwentyMilliSeconds });
      pump.feed(100, { offset: 99, width: SyncPulseWidth.TwentyMilliSeconds });
      expect(decoder.getStats().currentLine).toBe(0);

      // Once a full line of post-reset samples exists, decoding resumes.
      const spy = stubLineDecoder(decoder, 2, SSTV_MODES.PD120.width);
      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      expect(decoder.getStats().currentLine).toBe(2);

      spy.mockRestore();
      pump.restore();
    });

    test('clears the demodulated circular buffer so stale values cannot be read back', () => {
      const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
      const internal = internals(decoder);
      const pump = createSyncPump(decoder);
      decoder.start();

      pump.feed(2048);
      // Force recognizable stale values into the demodulated buffer
      internal.demodulatedBuffer.fill(0.9);
      expect(internal.demodulatedBuffer.some(v => v !== 0)).toBe(true);

      decoder.reset();
      expect(internal.demodulatedBuffer.every(v => v === 0)).toBe(true);
      pump.restore();
    });

    test('negative-timing (Scottie) first line cannot read pre-reset preamble samples', () => {
      const decoder = new SSTVDecoder(sampleRate, 'SCOTTIE_S1');
      const internal = internals(decoder) as DecoderInternals & {
        lineDecoder: ScottieS1LineDecoder;
      };
      expect(internal.lineDecoder).toBeInstanceOf(ScottieS1LineDecoder);

      const beginSamples = internal.lineDecoder.getBeginSamples(); // negative
      const endSamples = internal.lineDecoder.getEndSamples();
      const windowSamples = endSamples - beginSamples;
      expect(beginSamples).toBeLessThan(0);

      const pump = createSyncPump(decoder);
      decoder.start();

      // Fill and wrap the circular buffer with a long pre-reset session
      let fed = 0;
      while (fed < internal.bufferSize * 2) {
        pump.feed(4096);
        fed += 4096;
      }
      decoder.reset();

      // Anchor the first post-reset sync. The next sync follows after a
      // correctly spaced line, so the spacing guard accepts it — but the
      // Scottie extraction window starts |beginSamples| BEFORE the anchor
      // sync, which lies in pre-reset history. The window guard must drop it.
      const firstChunk = 500;
      pump.feed(firstChunk, { offset: firstChunk - 1, width: SyncPulseWidth.NineMilliSeconds });
      const lineSamples = lineSamplesFor('SCOTTIE_S1', sampleRate);
      const secondChunk = lineSamples - firstChunk;
      expect(secondChunk).toBeGreaterThan(Math.abs(beginSamples));
      pump.feed(secondChunk, {
        offset: secondChunk - 1,
        width: SyncPulseWidth.NineMilliSeconds,
      });
      expect(decoder.getStats().currentLine).toBe(0);

      // After enough post-reset samples cover the full negative-timing window,
      // a normally spaced line decodes (Scottie S1 outputs one row per line).
      pump.feed(lineSamples, { offset: lineSamples - 1, width: SyncPulseWidth.NineMilliSeconds });
      expect(decoder.getStats().currentLine).toBe(1);
      expect(windowSamples).toBeGreaterThan(0);
      pump.restore();
    });
  });

  describe('abnormal sync pulse spacing', () => {
    test('discards lines whose pulse spacing is far shorter than the mode line time', () => {
      const decoder = new SSTVDecoder(sampleRate, 'PD120');
      const pump = createSyncPump(decoder);
      decoder.start();
      const expected = lineSamplesFor('PD120', sampleRate);

      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);

      // A pulse only ~10% of a line later: spurious/missed sync, must be dropped
      const badGap = Math.round(expected * 0.1);
      pump.feed(badGap, { offset: badGap - 1, width: SyncPulseWidth.TwentyMilliSeconds });
      expect(decoder.getStats().currentLine).toBe(0);

      // The bad pulse re-anchors sync tracking, so a correctly spaced line
      // following it decodes normally.
      const spy = stubLineDecoder(decoder, 2, SSTV_MODES.PD120.width);
      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      expect(decoder.getStats().currentLine).toBe(2);

      spy.mockRestore();
      pump.restore();
    });

    test('discards lines whose pulse spacing is far longer than the mode line time', () => {
      const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
      const pump = createSyncPump(decoder);
      decoder.start();
      const expected = lineSamplesFor('ROBOT36', sampleRate);

      feedSyncLine(pump, 'ROBOT36', sampleRate, SyncPulseWidth.NineMilliSeconds);

      const hugeGap = Math.round(expected * 1.8);
      pump.feed(hugeGap, { offset: hugeGap - 1, width: SyncPulseWidth.NineMilliSeconds });
      expect(decoder.getStats().currentLine).toBe(0);

      feedSyncLine(pump, 'ROBOT36', sampleRate, SyncPulseWidth.NineMilliSeconds);
      feedSyncLine(pump, 'ROBOT36', sampleRate, SyncPulseWidth.NineMilliSeconds);
      // The two valid lines after re-anchoring produce one Robot36 line pair
      expect(decoder.getStats().currentLine).toBe(2);
      pump.restore();
    });

    test('accepts spacing within the tolerance as a valid line', () => {
      const decoder = new SSTVDecoder(sampleRate, 'PD120');
      const pump = createSyncPump(decoder);
      decoder.start();
      const expected = lineSamplesFor('PD120', sampleRate);

      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);

      const spy = stubLineDecoder(decoder, 2, SSTV_MODES.PD120.width);
      const slightlyLong = Math.round(expected * 1.1);
      pump.feed(slightlyLong, {
        offset: slightlyLong - 1,
        width: SyncPulseWidth.TwentyMilliSeconds,
      });
      expect(decoder.getStats().currentLine).toBe(2);

      spy.mockRestore();
      pump.restore();
    });
  });

  describe('progress and line cursor consistency', () => {
    test('PD mode advances the cursor by the number of rows actually written', () => {
      const decoder = new SSTVDecoder(sampleRate, 'PD120');
      const internal = internals(decoder) as DecoderInternals & { lineDecoder: PD120LineDecoder };
      const pump = createSyncPump(decoder);
      decoder.start();

      const modeHeight = SSTV_MODES.PD120.height; // 496 rows
      const modeWidth = SSTV_MODES.PD120.width;   // 640 px

      // Stub the expensive pixel decoding: this test verifies the decoder's
      // cursor/boundary bookkeeping, not the PD line decoder itself.
      const decodeSpy = stubLineDecoder(decoder, 2, modeWidth);

      // First pulse only anchors, no line is decoded.
      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      expect(decoder.getStats().currentLine).toBe(0);

      // Each subsequent valid pulse writes exactly two rows.
      const scanLines = modeHeight / 2; // 248 scan lines fill the image
      for (let i = 0; i < scanLines; i++) {
        feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      }
      expect(decodeSpy).toHaveBeenCalledTimes(scanLines);
      expect(decoder.getStats().currentLine).toBe(modeHeight);
      expect(decoder.getStats().progress).toBe(100);

      // One more scan line lands entirely past the image boundary: its rows
      // are skipped and must not push the cursor beyond the image height.
      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      expect(decoder.getStats().currentLine).toBe(modeHeight);
      expect(decoder.getStats().progress).toBe(100);

      decodeSpy.mockRestore();
      pump.restore();
    });

    test('Robot36 staged even lines do not advance the cursor until rows are emitted', () => {
      const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
      const internal = internals(decoder) as DecoderInternals & { lineDecoder: Robot36LineDecoder };
      const pump = createSyncPump(decoder);
      decoder.start();

      // Drive enough correctly spaced sync pairs for several line pairs.
      // Robot36 emits height=0 for an even (staged) line and height=2 when the
      // following odd line completes the pair.
      let emittedRows = 0;
      const decodeSpy = jest.spyOn(internal.lineDecoder, 'decodeScanLine');
      const pulses = 8;
      for (let i = 0; i < pulses; i++) {
        feedSyncLine(pump, 'ROBOT36', sampleRate, SyncPulseWidth.NineMilliSeconds);
      }

      for (const call of decodeSpy.mock.results) {
        const value = call.value as ReturnType<Robot36LineDecoder['decodeScanLine']>;
        if (value) emittedRows += value.height;
      }

      // First pulse anchors without decoding, so pulses-1 decode calls happened
      expect(decodeSpy).toHaveBeenCalledTimes(pulses - 1);
      // Cursor must equal the rows actually emitted (staged lines add nothing)
      expect(decoder.getStats().currentLine).toBe(emittedRows);
      expect(decoder.getStats().currentLine % 2).toBe(0);
      expect(decoder.getStats().currentLine).toBeLessThanOrEqual(SSTV_MODES.ROBOT36.height);
      pump.restore();
    });

    test('dropped lines leave the cursor and image untouched', () => {
      const decoder = new SSTVDecoder(sampleRate, 'PD120');
      const pump = createSyncPump(decoder);
      decoder.start();
      const expected = lineSamplesFor('PD120', sampleRate);
      // After start()/reset() the image is uniformly black; capture a digest
      // rather than a full-array copy of the ~1.2M-entry image buffer.
      const imageDigest = (): number => {
      const data = decoder.getImageData();
        let checksum = 0;
        for (let i = 0; i < data.length; i += 4096) {
          checksum = (checksum + data[i] + data[i + 1] + data[i + 2]) | 0;
        }
        return checksum;
      };
      const before = imageDigest();

      feedSyncLine(pump, 'PD120', sampleRate, SyncPulseWidth.TwentyMilliSeconds);
      const badGap = Math.round(expected * 0.4);
      pump.feed(badGap, { offset: badGap - 1, width: SyncPulseWidth.TwentyMilliSeconds });

      expect(decoder.getStats().currentLine).toBe(0);
      expect(imageDigest()).toBe(before);
      pump.restore();
    });
  });
});
