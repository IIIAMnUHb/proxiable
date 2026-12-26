FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
ENV PROXIABLE_DATA=/data
VOLUME /data
# 8080 = panel, 7000 = phone tunnel, 20000+ = per-phone proxy ports
EXPOSE 8080 7000 20000-20100
CMD ["node", "src/index.js"]
