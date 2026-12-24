(sudo apt-get install -y -qq fonts-noto-cjk fonts-roboto fonts-inter >/dev/null 2>&1; mkdir -p ~/.config/fontconfig; echo '<fontconfig><alias binding="strong"><family>system-ui</family><prefer><family>Roboto</family><family>Noto Sans CJK SC</family></prefer></alias><alias binding="strong"><family>sans-serif</family><prefer><family>Roboto</family><family>Noto Sans CJK SC</family></prefer></alias></fontconfig>' > ~/.config/fontconfig/fonts.conf; fc-cache -f; fc-match system-ui) & 
pnpm install --frozen-lockfile >/dev/null && pnpm run build || exit 1
wait
node scripts/check-screens/check.mjs google-chrome pictures "95-server"
