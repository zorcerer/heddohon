# Models

`umxhq-vocals.onnx` finds the vocals in a song for karaoke
(`src/lib/server/karaoke/`). It is the vocal model of
[Open-Unmix](https://github.com/sigsep/open-unmix-pytorch) 1.3.0, `umxhq`,
trained on MUSDB18-HQ, with the weights published under the MIT licence in
[Zenodo record 3370489](https://doi.org/10.5281/zenodo.3370489). The
licence is in `LICENSE-open-unmix`.

`export.py` made it: the model exported to ONNX for a block of 576 frames
(13.4 seconds at 44.1kHz), with its weights quantised to 8 bits. That makes
it 9MB, against 36MB at 32 bits, and the vocals it finds are at cosine 0.9998
to the 32-bit model's (measured on 2026-12-08 on a 60-second excerpt).

SHA-256 of `umxhq-vocals.onnx`:
`97937115457ee693a51386d2912bc3fcb280957b8830a4763950a1b97f80609f`
