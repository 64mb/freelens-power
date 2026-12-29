FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && node -p "require('node:tls').rootCertificates.join('\\n')" > /tmp/roots.pem \
    && echo 'Acquire::https::CaInfo "/tmp/roots.pem";' > /etc/apt/apt.conf.d/90-e2e-roots \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates xvfb xauth fonts-liberation zlib1g-dev \
       libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libdrm2 libxkbcommon0 libgl1 libsecret-1-0 \
    && rm -rf /var/lib/apt/lists/* /tmp/roots.pem /etc/apt/apt.conf.d/90-e2e-roots

WORKDIR /opt
COPY --chmod=755 Freelens.AppImage /opt/Freelens.AppImage
RUN ./Freelens.AppImage --appimage-extract > /dev/null
WORKDIR /work
ENV FREELENS_EXECUTABLE=/opt/squashfs-root/freelens \
    EXTENSION_ARCHIVE=/work/extension.tgz \
    KUBECONFIG=/work/kubeconfig \
    E2E_KUBECTL=/work/kubectl \
    PLAYWRIGHT_HTML_OPEN=never
ENTRYPOINT ["xvfb-run", "--auto-servernum", "--server-args=-screen 0 1600x1200x24 -nolisten tcp", "node", "node_modules/@playwright/test/cli.js", "test", "--config=e2e/playwright.config.ts"]
