# Web・Worker・マイグレーションで共通の、1つのイメージ。起動するコマンドで役割を分ける
#   Web: node apps/server/dist/web.js   Worker: node apps/server/dist/worker.js   移行: node apps/server/dist/migrate.js
# 社内で決まっているベースイメージ(UBI の nodejs-24 など、glibc のもの)がある場合は NODE_IMAGE で替える
ARG NODE_IMAGE=docker.io/library/node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# 閉域で作り直すときは --build-context npmcache=<npm のキャッシュ> で、持ち込んだものに置き換える
FROM scratch AS npmcache

FROM ${NODE_IMAGE} AS build
USER 0
WORKDIR /build
ARG NPM_FLAGS=""
ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org/
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
# 社内の認証局で署名された Registry を使うときは --secret id=ca,src=<PEM> を渡す
RUN --mount=type=bind,from=npmcache,source=/,target=/npm-cache,rw --mount=type=secret,id=ca,required=false \
    if [ -s /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --cache /npm-cache --no-audit --no-fund ${NPM_FLAGS}
COPY packages packages
COPY apps apps
RUN npm run build && npm prune --omit=dev --offline --no-audit --no-fund \
 && rm -rf node_modules/@pws node_modules/.package-lock.json \
 && mkdir -p node_modules/@pws && ln -s ../../packages/shared node_modules/@pws/shared \
 && find apps/server/dist packages/shared/dist -name '*.d.ts' -delete

FROM ${NODE_IMAGE}
ARG VERSION=dev
LABEL org.opencontainers.image.title="playwright-webservice" org.opencontainers.image.version="${VERSION}"
ENV NODE_ENV=production WEB_ROOT=/app/apps/web/dist PORT=8080
WORKDIR /app
COPY --from=build /build/node_modules node_modules
COPY --from=build /build/packages/shared/package.json packages/shared/
COPY --from=build /build/packages/shared/dist packages/shared/dist
COPY --from=build /build/apps/server/package.json apps/server/
COPY --from=build /build/apps/server/dist apps/server/dist
COPY --from=build /build/apps/server/drizzle apps/server/drizzle
COPY --from=build /build/apps/web/dist apps/web/dist
# 証跡の保存先。Docker の名前付きボリュームは、ここの所有者と権限を引き継ぐ
RUN install -d -o 1001 -g 0 -m 2770 /var/lib/pws/artifacts
# OpenShift は任意のUID(グループ0)で動かす。アプリは /app に書き込まない
USER 1001:0
EXPOSE 8080
CMD ["node", "--enable-source-maps", "apps/server/dist/web.js"]
