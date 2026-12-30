for k in 1 2; do node run.mjs chrome 8101 now$k / slow; node run.mjs chrome 8102 fix$k / slow; done; node run.mjs chrome 8102 fix / fast
