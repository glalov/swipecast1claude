node hold.mjs webkit 8101 NOW; node hold.mjs webkit 8102 FIX; for k in 1 2; do node run.mjs webkit 8101 now$k / slow; node run.mjs webkit 8102 fix$k / slow; done; node run.mjs webkit 8102 fix / fast
