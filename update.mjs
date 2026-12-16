#!/usr/bin/env node
/**
 * 🔄 AI Yak Harness Project Updater (CLI Entrypoint)
 *
 * Делегирует выполнение в setup.mjs в режиме бережного обновления (`updateOnly: true`):
 * обновляет скрипты, хуки и скиллы, добавляет новые команды v10 и предупреждает
 * о несовместимых/отсутствующих зависимостях без перезаписи пользовательских правил.
 */
import { main } from './setup.mjs';

main({ updateOnly: true });
