"""Run Transkun's command line, printing `PROGRESS <0..1>` after each segment of the audio it transcribes.

Usage: transkun_progress.py <in.wav> <out.mid> [--device DEVICE]
"""
import math
import runpy

import moduleconf


def report_progress(model: type) -> None:
    """Makes `model`, a Transkun model class, print how many of its segments are transcribed."""
    transcribe, transcribe_frames = model.transcribe, model.transcribeFrames
    segments = done = 0

    def counting_transcribe(self, x, *args, **kwargs):
        nonlocal segments, done
        # as transcribe does: it pads both ends of the audio, then takes one segment per step through it
        padding = math.ceil((self.segmentSizeInSecond - self.segmentHopSizeInSecond) * self.fs)
        step = math.ceil(self.segmentHopSizeInSecond * self.fs / self.hopSize) * self.hopSize
        segments, done = math.ceil((x.shape[0] + 2 * padding) / step), 0
        return transcribe(self, x, *args, **kwargs)

    def counting_transcribe_frames(self, *args, **kwargs):
        nonlocal done
        result = transcribe_frames(self, *args, **kwargs)
        done += 1
        print(f"PROGRESS {done / segments}", flush=True)
        return result

    model.transcribe = counting_transcribe
    model.transcribeFrames = counting_transcribe_frames


def main() -> None:
    parse = moduleconf.parseFromFile

    def parse_and_patch(path):
        # the conf names the model class, so it is known only once Transkun has read it
        conf = parse(path)
        report_progress(conf["Model"].module.TransKun)
        return conf

    moduleconf.parseFromFile = parse_and_patch
    # alter_sys: Transkun finds its weights beside the module that is `__main__`
    runpy.run_module("transkun.transcribe", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
