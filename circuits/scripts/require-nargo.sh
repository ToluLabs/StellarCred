# shellcheck shell=bash
# nargo preflight shared by the shell helpers in circuits/scripts/ (#1379).
#
# Source it after the script has put ~/.nargo/bin on PATH, and call
# require_nargo before the first nargo command:
#
#   export PATH="$HOME/.nargo/bin:$HOME/.bb/bin:$PATH"
#   source "$ROOT/scripts/require-nargo.sh"
#   require_nargo
#
# With nargo on PATH, require_nargo prints nothing and returns 0, so the
# script runs exactly as before. Without it, it prints install instructions to
# stderr and exits the calling script with status 127 (the shell's own status
# for "command not found"). Without this check a missing nargo shows up as a
# bare "nargo: command not found", or not at all: gen_inputs.sh pipes
# `nargo execute 2>&1` into grep inside $(...), so it used to exit 0 after
# rewriting every Prover.toml with a zero commitment.
#
# The message is the same text nargoMissingMessage() in require-nargo.js
# prints, and the pinned version matches build.sh and testvectors.js.
# test/circuit-scripts-require-nargo.test.js keeps them in step.

NARGO_REQUIRED_VERSION="1.0.0-beta.9"
NARGO_INSTALL_URL="https://noir-lang.org/docs/getting_started/noir_installation"
NARGO_MISSING_EXIT_CODE=127

# require_nargo [version]
# version defaults to NARGO_REQUIRED_VERSION; build.sh passes its NOIR_VERSION.
require_nargo() {
  command -v nargo >/dev/null 2>&1 && return 0

  local version="${1:-$NARGO_REQUIRED_VERSION}"
  local script
  script="$(basename "$0")"
  # The $HOME and `make doctor` below are text for the reader, not expansions.
  # shellcheck disable=SC2016
  {
    printf 'error: %s needs nargo, the Noir compiler, but it is not on PATH.\n' "$script"
    printf '\n'
    printf 'StellarCred circuits are pinned to nargo %s, the version the on-chain\n' "$version"
    printf 'verifier was built against. Install that exact version:\n'
    printf '\n'
    printf '  curl -sSfL https://raw.githubusercontent.com/noir-lang/noirup/main/install | bash\n'
    printf '  export PATH="$HOME/.nargo/bin:$PATH"\n'
    printf '  noirup -v %s\n' "$version"
    printf '\n'
    printf 'Install guide: %s\n' "$NARGO_INSTALL_URL"
    printf 'Project setup: SETUP.md, section "Noir circuits (nargo + bb)"\n'
    printf 'Then run `make doctor` to check the rest of the toolchain.\n'
  } >&2
  exit "$NARGO_MISSING_EXIT_CODE"
}
