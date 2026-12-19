#!/bin/sh
# Stands in for `omc ask`: answers with the real prompt, which is the template fixture.
cat "$(dirname "$0")/template.txt"
