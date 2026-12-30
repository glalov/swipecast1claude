for k in 1 2; do node run.mjs webkit 8102 fix$k / slow; done; node banner.mjs 8102 FIX 1600,3000 2;  node banner.mjs 8101 NOW 1600,3000 1; node run.mjs webkit 8102 fix /browse-castings,/pricing fast
