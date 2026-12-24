(sudo apt-get install -y -qq fonts-noto-cjk fonts-roboto >/dev/null 2>&1; fc-cache -f) & 
pnpm install --frozen-lockfile >/dev/null && pnpm run build || exit 1
wait
node scripts/check-screens/check.mjs google-chrome pictures "NEWLOOK"
