#!/usr/bin/env bash
# Ветка data: общая для заданий, которые пишут в неё файлы.
#
#   data-branch.sh pull <адрес репозитория>             — забрать в ./data-branch
#   data-branch.sh push <адрес репозитория> <описание>  — отправить изменения
#
# Чужие файлы сохраняются: ветка забирается целиком, меняется только своё.
# «Ветки нет» и «ветку не удалось забрать» — разные случаи: при сбое сети задание
# останавливается, а не начинает ветку с нуля.
set -euo pipefail
mode=$1
url=$2
if [ "$mode" = pull ]; then
  # Отдельной строкой: внутри условия set -e не сработал бы на сбой сети.
  head=$(git ls-remote --heads "$url" data)
  if [ -n "$head" ]; then
    git clone -q --depth 1 --branch data "$url" data-branch
  else
    echo "ветки data ещё нет — создаётся"
    git init -q -b data data-branch
  fi
else
  cd data-branch
  git config user.name "dual-assets-recorder"
  git config user.email "actions@github.com"
  git add -A
  if git diff --cached --quiet; then
    echo "изменений нет"
    exit 0
  fi
  git commit -q -m "$3 $(date -u '+%Y-%m-%d %H:%M UTC')"
  # Архив ставок велик, и история ветки не нужна: record.yml оставляет один
  # коммит (SQUASH=1). Остальные дописывают обычным коммитом, без force.
  if [ "${SQUASH:-}" = 1 ]; then
    git checkout -q --orphan flat
    git add -A
    git commit -q -m "$3 $(date -u '+%Y-%m-%d %H:%M UTC')"
    git push -q --force "$url" flat:data
  else
    git push -q "$url" HEAD:data
  fi
  echo "отправлено"
fi
