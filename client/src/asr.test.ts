import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gpuOnly, pickAsrModel } from './asr';

test('Whisper-Modell passend zum Gerät', () => {
  const all = ['onnx-community/whisper-base', 'onnx-community/whisper-small', 'onnx-community/whisper-large-v3-turbo'];
  const pc = { webgpu: true, f16: true, mobile: false, cores: 16, memGB: 16 };
  const pcNoF16 = { webgpu: true, f16: false, mobile: false, cores: 8 };
  const laptopCpu = { webgpu: false, f16: false, mobile: false, cores: 8 };
  const oldPc = { webgpu: false, f16: false, mobile: false, cores: 4 };
  const ipad = { webgpu: true, f16: true, mobile: true, ios: true, cores: 6 };
  assert.equal(pickAsrModel(all, pc), all[2]);
  assert.equal(pickAsrModel(all, pc, 'wasm'), all[1], 'WASM erzwungen → nie large');
  assert.equal(pickAsrModel(all, pcNoF16), all[1]);
  assert.equal(pickAsrModel(all, laptopCpu), all[1]);
  assert.equal(pickAsrModel(all, oldPc), all[0]);
  assert.equal(pickAsrModel(all, ipad), all[0]);
  // Nur was der Server anbietet
  assert.equal(pickAsrModel(all.slice(0, 2), pc), all[1]);
  assert.equal(pickAsrModel(['onnx-community/whisper-large-v3-turbo', 'onnx-community/whisper-small'], ipad), 'onnx-community/whisper-small');
  assert.ok(gpuOnly(all[2]) && !gpuOnly(all[1]));
});
