#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/student-spark}"
APP_NAME="${APP_NAME:-studentspark-api}"
BRANCH="${BRANCH:-main}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8083/health}"

echo "=========================================="
echo " Deploying $APP_NAME from branch $BRANCH"
echo " Directory: $APP_DIR"
echo "=========================================="

cd "$APP_DIR"

if [ ! -f ".env" ]; then
  echo "ERROR: .env file not found in $APP_DIR"
  exit 1
fi

echo "[1/6] Pulling latest code..."
git fetch origin "$BRANCH"
git reset --hard "origin/$BRANCH"

echo "[2/6] Installing dependencies..."
npm ci --legacy-peer-deps --no-audit --no-fund

echo "[3/6] Running Prisma migrations..."
npx prisma migrate deploy

echo "[4/6] Generating Prisma client..."
npx prisma generate

echo "[5/6] Building NestJS application..."
npm run build

echo "[6/6] Restarting PM2 process..."
if pm2 describe "$APP_NAME" > /dev/null 2>&1; then
  pm2 reload "$APP_NAME" --update-env || pm2 restart "$APP_NAME" --update-env
else
  pm2 start dist/main.js --name "$APP_NAME"
fi
pm2 save

echo "Checking local health endpoint ($HEALTH_URL)..."
for i in $(seq 1 30); do
  if curl -fsS "$HEALTH_URL" > /dev/null 2>&1; then
    echo "Deploy successful! $APP_NAME is healthy."
    exit 0
  fi
  sleep 2
done

echo "WARNING: $APP_NAME started, but health check did not respond within 60s."
echo "Check that PORT in .env matches HEALTH_URL ($HEALTH_URL)."
pm2 logs "$APP_NAME" --lines 30 --nostream || true
exit 1
