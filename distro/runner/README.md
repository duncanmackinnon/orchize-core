# Orchize sealed runner

This image is the only supported environment for generated programs and benchmark
verifiers. It contains Node 24, Python 3.12, and npm solely to execute already-defined
package scripts. The router starts it with no network, a read-only root filesystem,
all Linux capabilities dropped, `no-new-privileges`, fixed CPU/RAM/PID limits, and
read-only input and verifier mounts. Package installation cannot modify the mounted
workspace and is not an approved agent action.

Build it on the approved release machine, inspect its content, push it to the private
registry, and record the registry-provided `sha256:` manifest digest in the release
manifest. A tag or a locally calculated placeholder is not sufficient for a release.
For local development only, the runner also accepts Docker's exact content-addressed
`sha256:` image ID when both the configured image and digest equal that ID. This local
reference cannot be pulled or shipped as a release dependency. Until one of those
immutable references is configured, generated-code execution fails closed.

Generated programs write only to a unique local-driver tmpfs volume with byte and
inode quotas. The router verifies the volume's ownership and mount options before
use, then freezes the producing container and all descendants before collecting
outputs. A separate trusted collector uses the same pinned image, mounts the volume
read-only, and receives no input or verifier mount. Its only writable host mount is
the empty managed output directory for that attempt.

The fixed collector validates the complete output tree before writing, rejects
links, special files, unsafe paths, and undeclared or oversized outputs, then copies
regular files using exclusive creation and bounded buffers. It never executes an
artifact or extracts an untrusted archive. `docker cp` is not used because Docker
does not support copying tmpfs content through that command. The producer remains
paused until collection ends; cleanup targets only the exact containers and owned
volume created for the attempt.

Verifiers live outside task space and subsequently receive the collected host output
and their own verifier bundle read-only. Their canonical tree hash is bound into the
execution approval. See [the live parallel verification](../../docs/verification/sealed-parallel.md)
for measured behavior and the scope of that evidence.
