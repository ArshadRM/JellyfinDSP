# Use Node base image
FROM node:22-alpine

# Install nginx for serving the build
RUN apk add --no-cache nginx

WORKDIR /app

# Install dependencies (cached unless package.json changes).
# devDependencies are required: `npm run build` is `tsc -b && vite build`.
COPY package*.json ./
RUN npm install --include=dev

# Copy source code
COPY . .

# Setup Nginx configuration
RUN mkdir -p /run/nginx /var/lib/nginx/html
COPY nginx.conf /etc/nginx/http.d/default.conf

EXPOSE 80

# Build at IMAGE BUILD time, not in CMD. Building in CMD wrote a root-owned dist/
# straight into the host working tree whenever the repo was bind-mounted, which
# broke local `npm run build` with EACCES. The bundle now lives in nginx's html
# root inside the image and nothing here can touch the host checkout.
RUN npm run build \
  && rm -rf /var/lib/nginx/html/* \
  && cp -r dist/* /var/lib/nginx/html/ \
  && rm -rf dist

# The bundle is already in place from the build layer: the container only serves it.
CMD ["nginx", "-g", "daemon off;"]
