set -e

# Generate typescript declarations
tsc -p "tsconfig.d${WEB3JS_EXPERIMENTAL:+.experimental}.json" -d

# Flatten typescript declarations
rolldown -c rolldown.config.types.mjs
