"""Turns audio files into Discogs-EffNet embeddings. It knows nothing about the library.

Reads one JSON request per line from stdin: {"path": "/music/a.webm"}
Writes one JSON response per line to stdout, after a first line that reports the loaded model.
Everything else goes to stderr. It ends, even while it is working, when stdin closes or the process
that started it dies.

Preprocessing is the one documented for the model (https://essentia.upf.edu/models.html):
16 kHz mono audio; TensorflowPredictEffnetDiscogs makes the mel spectrogram itself, and output
"PartitionedCall:1" holds one 1280-dimensional embedding per patch of 128 frames, every 62 frames.
"""

import argparse
import base64
import json
import os
import queue
import signal
import subprocess
import sys
import tempfile
import threading
import time

SAMPLE_RATE = 16000
DIMENSIONS = 1280
MODEL_OUTPUT = "PartitionedCall:1"
FRAME_HOP = 256
PATCH_FRAMES = 128
PATCH_HOP = 62
# Long recordings are analyzed in parts, so memory does not grow with their duration. Each part
# fills five batches of 64 patches, and the next one starts where its next patch would.
PART_PATCHES = 320
PART_SAMPLES = (PATCH_FRAMES + PATCH_HOP * (PART_PATCHES - 1)) * FRAME_HOP
PART_STEP = PART_PATCHES * PATCH_HOP * FRAME_HOP
MIN_SAMPLES = PATCH_FRAMES * FRAME_HOP


class AudioError(Exception):
    """The file cannot be analyzed; the next one may be fine."""


def limit_resources(threads, cpus):
    """Must run before TensorFlow is loaded; FFmpeg inherits these limits."""
    for name in ("TF_NUM_INTRAOP_THREADS", "OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
        os.environ[name] = str(threads)
    os.environ["TF_NUM_INTEROP_THREADS"] = "1"
    os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
    os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
    if hasattr(os, "nice"):
        os.nice(15)
    # Chosen by the parent, which knows the other workers.
    if cpus and hasattr(os, "sched_setaffinity"):
        try:
            os.sched_setaffinity(0, cpus)
        except OSError as error:
            print(f"Could not use CPUs {cpus}: {error}", file=sys.stderr)


def allowed_cpus():
    return sorted(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else None


def end_with_parent(parent_pid):
    """Linux ends this process even in the middle of an inference, when Python code cannot run."""
    if not sys.platform.startswith("linux") or not parent_pid:
        return
    import ctypes

    pr_set_pdeathsig = 1
    ctypes.CDLL(None).prctl(pr_set_pdeathsig, signal.SIGKILL)
    if os.getppid() != parent_pid:  # It died before the line above.
        os._exit(1)


def elapsed_ms(started):
    return (time.perf_counter() - started) * 1000


def peak_memory_mb():
    try:
        import resource
    except ImportError:
        return None
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


class Embedder:
    def __init__(self, model_path, ffmpeg):
        started = time.perf_counter()
        import numpy
        import essentia
        from essentia.standard import TensorflowPredictEffnetDiscogs

        essentia.log.infoActive = False
        essentia.log.warningActive = False
        self.np = numpy
        self.ffmpeg = ffmpeg
        self.decoder = None
        self.predict = TensorflowPredictEffnetDiscogs(
            graphFilename=model_path, output=MODEL_OUTPUT
        )
        self.load_ms = elapsed_ms(started)

    def embed(self, path):
        np = self.np
        started = time.perf_counter()
        decode_ms = inference_ms = 0.0
        total = np.zeros(DIMENSIONS, dtype=np.float64)
        patches = samples = 0
        peak = 0.0
        pending = np.empty(0, dtype=np.float32)
        with tempfile.TemporaryFile() as errors:
            decoder = subprocess.Popen(
                # The "file:" prefix keeps names from being read as another protocol.
                [self.ffmpeg, "-nostdin", "-v", "error", "-i", "file:" + path, "-map", "0:a:0",
                 "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "f32le", "pipe:1"],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors,
                start_new_session=True,
            )
            self.decoder = decoder
            try:
                while True:
                    part_started = time.perf_counter()
                    data = decoder.stdout.read((PART_SAMPLES - len(pending)) * 4)
                    audio = np.frombuffer(data[: len(data) // 4 * 4], dtype="<f4")
                    decode_ms += elapsed_ms(part_started)
                    samples += len(audio)
                    if len(audio):
                        peak = max(peak, float(np.abs(audio).max()))
                    pending = np.concatenate((pending, audio)).astype(np.float32)
                    is_last = len(pending) < PART_SAMPLES
                    if len(pending) >= MIN_SAMPLES:
                        part_started = time.perf_counter()
                        output = np.asarray(self.predict(pending), dtype=np.float64)
                        inference_ms += elapsed_ms(part_started)
                        if output.size:
                            if output.ndim != 2 or output.shape[1] != DIMENSIONS:
                                raise RuntimeError(f"unexpected model output {output.shape}")
                            total += output.sum(axis=0)
                            patches += len(output)
                    if is_last:
                        break
                    pending = pending[PART_STEP:]
                exit_code = decoder.wait()
            finally:
                decoder.stdout.close()
                if decoder.poll() is None:
                    decoder.kill()
                    decoder.wait()
            errors.seek(0, os.SEEK_END)
            errors.seek(max(0, errors.tell() - 400))
            message = " ".join(errors.read().decode("utf-8", "replace").split())
        if exit_code:
            raise AudioError(f"FFmpeg could not decode the file: {message or exit_code}")
        if not patches:
            raise AudioError("The audio is shorter than two seconds.")
        if peak < 1e-4:
            raise AudioError("The audio is silent.")
        mean = total / patches
        if not np.isfinite(mean).all():
            raise AudioError("The model returned invalid values.")
        return mean.astype("<f4"), {
            "audio_seconds": samples / SAMPLE_RATE,
            "patches": patches,
            "audio_decode_ms": decode_ms,
            "embedding_inference_ms": inference_ms,
            "embedding_total_ms": elapsed_ms(started),
            "peak_memory_mb": peak_memory_mb(),
        }


def self_test(embedder):
    """Run while the image is built, so that a broken engine never reaches the bot."""
    np = embedder.np
    vectors = []
    with tempfile.TemporaryDirectory() as directory:
        for name, source in (("tone", "sine=frequency=330:duration=8"),
                             ("noise", "anoisesrc=duration=8:amplitude=0.3")):
            path = os.path.join(directory, name + ".wav")
            subprocess.run([embedder.ffmpeg, "-v", "error", "-f", "lavfi", "-i", source, path],
                           check=True)
            vector, details = embedder.embed(path)
            vectors.append(vector / np.linalg.norm(vector))
            print(name, json.dumps(details), file=sys.stderr)
    similarity = float(np.dot(*vectors))
    print(f"similarity of tone and noise: {similarity:.3f}", file=sys.stderr)
    if similarity > 0.999:
        raise SystemExit("Self-test failed: different sounds have the same embedding.")
    print("Self-test passed.", file=sys.stderr)


def read_requests(requests, embedder):
    """Runs in a thread to notice at any time that stdin closed."""
    # readline() returns each request at once; iterating over stdin could buffer.
    for line in iter(sys.stdin.buffer.readline, b""):
        requests.put(json.loads(line))
    decoder = embedder.decoder
    if decoder and decoder.poll() is None:
        decoder.kill()
        decoder.wait()
    os._exit(0)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--cpus", type=lambda text: [int(cpu) for cpu in text.split(",")])
    parser.add_argument("--parent-pid", type=int)
    parser.add_argument("--self-test", action="store_true")
    options = parser.parse_args()

    # Native libraries print to stdout too, which must not mix with the responses.
    responses = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)

    def respond(message):
        responses.write(json.dumps(message) + "\n")
        responses.flush()

    # Ctrl+C reaches the whole process group; the parent decides when this process ends.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    end_with_parent(options.parent_pid)
    limit_resources(options.threads, options.cpus)
    if options.self_test:
        self_test(Embedder(options.model, options.ffmpeg))
        return

    embedder = Embedder(options.model, options.ffmpeg)
    requests = queue.Queue()
    # Not before the model is loaded: on Windows, loading libraries blocks while stdin is read.
    threading.Thread(target=read_requests, args=(requests, embedder), daemon=True).start()
    respond({"ready": True, "embedding_model_load_ms": embedder.load_ms, "cpus": allowed_cpus()})

    while True:
        request = requests.get()
        try:
            vector, details = embedder.embed(request["path"])
            respond({"ok": True, **details,
                     "embedding": base64.b64encode(vector.tobytes()).decode("ascii")})
        except Exception as error:  # One unusual file must not end the worker.
            respond({"ok": False, "audio": isinstance(error, AudioError),
                     "error": str(error) or type(error).__name__})


if __name__ == "__main__":
    main()
