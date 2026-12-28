import createRNNWasmModuleSync from './rnnoise-lib/rnnoise-sync.js';
import RnnoiseProcessor from './rnnoise-lib/rnnoise-processor.js';
import leastCommonMultiple from './rnnoise-lib/math.js';

// NoiseSuppressorWorklet.js
const NoiseSuppressorWorklet_Name = "NoiseSuppressorWorklet";
const HEADROOM_GAIN = 10 ** (-3 / 20);
const LIMITER_KNEE = 0.9;
const KNEE_WIDTH = 1 - LIMITER_KNEE;

// Import the synchronous rnnoise wasm module (assumed to be available as global or via bundler)
// Since we are in AudioWorkletGlobalScope, we assume createRNNWasmModuleSync is already defined.
// If not, it must be imported from "./generated/rnnoise-sync". For standalone file we keep it as is.
// In a real scenario you would include the generated wasm module script before this.
// Here we assume it is available (e.g., via importScripts or bundled).
// For the purpose of this transformation, we leave the reference as is.
// The user will need to ensure that createRNNWasmModuleSync is defined.

class NoiseSuppressorWorklet extends AudioWorkletProcessor {
    constructor() {
        super();

        this._denoiseProcessor = new RnnoiseProcessor(createRNNWasmModuleSync());
        this._denoiseSampleSize = this._denoiseProcessor.getSampleLength();
        this._procNodeSampleRate = 128;
        this._circularBufferLength = leastCommonMultiple(
            this._procNodeSampleRate,
            this._denoiseSampleSize
        );
        this._circularBuffer = new Float32Array(this._circularBufferLength);
        this._inputBufferLength = 0;
        this._denoisedBufferLength = 0;
        this._denoisedBufferIndx = 0;
        this._intensity = 1.0;
        this._resetLevels();

        this.port.onmessage = (event) => {
            if (event.data.type === 'setIntensity') {
                this._intensity = Math.max(0, Math.min(1, event.data.value));
            }
        };
    }

    _resetLevels() {
        this._samples = 0;
        this._overloads = 0;
        this._limited = 0;
        this._peakBefore = 0;
        this._peakAfter = 0;
    }

    _limitOutput(frame) {
        for (let i = 0; i < frame.length; i++) {
            const peak = Math.abs(frame[i]);
            this._peakBefore = Math.max(this._peakBefore, peak);
            if (peak > 1) this._overloads++;

            let level = peak * HEADROOM_GAIN;
            if (level > LIMITER_KNEE) {
                // Match the linear slope at the knee and approach full scale smoothly.
                level = LIMITER_KNEE + KNEE_WIDTH * Math.tanh((level - LIMITER_KNEE) / KNEE_WIDTH);
                this._limited++;
            }
            frame[i] = Math.sign(frame[i]) * level;
            this._peakAfter = Math.max(this._peakAfter, level);
        }

        this._samples += frame.length;
        if (this._samples >= sampleRate) {
            if (this._overloads || this._limited) {
                this.port.postMessage({
                    type: 'rnnoiseOverload',
                    samples: this._samples,
                    overFullScaleSamples: this._overloads,
                    limitedSamples: this._limited,
                    peakBefore: this._peakBefore,
                    peakAfter: this._peakAfter
                });
            }
            this._resetLevels();
        }
    }

    process(inputs, outputs) {
        const inData = inputs[0][0];
        const outData = outputs[0][0];

        if (!inData) {
            return true;
        }

        // Append new raw PCM samples
        this._circularBuffer.set(inData, this._inputBufferLength);
        this._inputBufferLength += inData.length;

        // Process as many complete frames as possible
        for (
            ;
            this._denoisedBufferLength + this._denoiseSampleSize <= this._inputBufferLength;
            this._denoisedBufferLength += this._denoiseSampleSize
        ) {
            const denoiseFrame = this._circularBuffer.subarray(
                this._denoisedBufferLength,
                this._denoisedBufferLength + this._denoiseSampleSize
            );
            this._denoiseProcessor.processAudioFrame(denoiseFrame, true, this._intensity);
            this._limitOutput(denoiseFrame);
        }

        // Determine how much denoised audio is available to output
        let unsentDenoisedDataLength;
        if (this._denoisedBufferIndx > this._denoisedBufferLength) {
            unsentDenoisedDataLength = this._circularBufferLength - this._denoisedBufferIndx;
        } else {
            unsentDenoisedDataLength = this._denoisedBufferLength - this._denoisedBufferIndx;
        }

        // If we have enough denoised data to fill the output buffer, copy it
        if (unsentDenoisedDataLength >= outData.length) {
            const denoisedFrame = this._circularBuffer.subarray(
                this._denoisedBufferIndx,
                this._denoisedBufferIndx + outData.length
            );
            outData.set(denoisedFrame, 0);
            this._denoisedBufferIndx += outData.length;
        }

        // Wrap around when reaching the end of the circular buffer
        if (this._denoisedBufferIndx === this._circularBufferLength) {
            this._denoisedBufferIndx = 0;
        }

        // Reset indices when the circular buffer is fully consumed
        if (this._inputBufferLength === this._circularBufferLength) {
            this._inputBufferLength = 0;
            this._denoisedBufferLength = 0;
        }

        return true;
    }
}

registerProcessor(NoiseSuppressorWorklet_Name, NoiseSuppressorWorklet);
