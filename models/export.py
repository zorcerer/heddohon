# Writes umxhq-vocals.onnx: Open-Unmix's umxhq vocal model (MIT, Zenodo record
# 3370489) for a fixed block of 576 frames, magnitude spectrogram in, vocal
# magnitude out, [1, 2, 2049, 576], with its weights quantised to 8 bits.
#
#   pip install --index-url https://download.pytorch.org/whl/cpu \
#       --extra-index-url https://pypi.org/simple torch openunmix==1.3.0 onnx onnxruntime
#   python models/export.py
import os
import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from openunmix import umxhq

here = os.path.dirname(os.path.abspath(__file__))
full = os.path.join(here, 'umxhq-vocals-fp32.onnx')
vocals = umxhq(targets=['vocals'], residual=True, niter=0, device='cpu').target_models['vocals'].eval()
with torch.no_grad():
	torch.onnx.export(vocals, (torch.rand(1, 2, 2049, 576) * 0.1,), full, input_names=['mix'], output_names=['vocals'], opset_version=17, dynamo=False)
quantize_dynamic(full, os.path.join(here, 'umxhq-vocals.onnx'), weight_type=QuantType.QInt8)
os.remove(full)
