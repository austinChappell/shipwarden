# The pinned versions of the runtime package for SSH hosts (docs/ssh-hosts-design.md, section 4).
# The other scripts in this folder read this file with ". versions.sh". pack.mjs reads NODE_VERSION.
#
# To use a new Node version, change NODE_VERSION and the two hashes. The hashes are in
# https://nodejs.org/dist/v<version>/SHASUMS256.txt (the lines for node-v<version>-linux-<arch>.tar.gz).

# The Node of the package (bin/node). pty.node builds against the headers of this version.
NODE_VERSION=24.24.0
NODE_SHA256_X64=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
NODE_SHA256_ARM64=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8

# The build image of pty.node. AlmaLinux 8 has glibc 2.28, so the addon loads on Debian 10, Ubuntu 20.04, RHEL 8 and
# newer systems.
BUILD_IMAGE=almalinux:8

# The folder of the downloads and of the built pty.node on a development Mac.
RUNTIME_CACHE=${SHIPWARDEN_RUNTIME_CACHE:-$HOME/.cache/shipwarden/host-runtime}
