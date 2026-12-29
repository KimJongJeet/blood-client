#!/bin/bash
P="${SVM_SRC:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
M=~/.cache/blood-svm/machine; mkdir -p $M/fixtures
cp "$P"/elf*.blood "$P"/machine*.blood "$P"/pure*.blood "$P"/curve*.blood "$P"/tape*.blood $M/; cp "$P"/fixtures/random.bin "$P"/fixtures/real.bin "$P"/fixtures/strict.bin "$P"/fixtures/lenient.bin $M/fixtures/
