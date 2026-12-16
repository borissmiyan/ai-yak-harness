import { describe, expect, it } from 'vitest';
import { auditUiAndI18n } from '../verify-ui-and-i18n-hygiene.mjs';

describe('UI & i18n Hygiene Gate v4 (verify-ui-and-i18n-hygiene.mjs)', () => {
  it('flags missing error keys passed to error helpers and passes existing/pluralized keys', () => {
    const localeKeyMap = new Map([
      ['ru', new Map([['common', new Set(['error_parsing_audio', 'item_count'])]])],
      ['en', new Map([['common', new Set(['error_parsing_audio', 'item_count'])]])],
    ]);

    const res = auditUiAndI18n(
      [
        {
          relPath: 'src/core/services/api/audio.ts',
          content: `
            handleApiError(err, 'error_parsing_audio');
            handleApiError(err, 'error_ghost_key');
          `,
        },
      ],
      {
        localeKeyMap,
        profile: { overrides: { uiHygiene: { errorHelperNames: ['handleApiError'] } } },
      }
    );

    expect(res.violations.map(v => v.key)).toEqual([
      'I18N_MISSING_ERROR_KEY:ru:error_ghost_key',
      'I18N_MISSING_ERROR_KEY:en:error_ghost_key',
    ]);
  });

  it('catches nested modals with zIndex below sheetMinZIndex inside SpringSheet files', () => {
    const res = auditUiAndI18n(
      [
        {
          relPath: 'src/features/recurring/BadForm.tsx',
          content: `<SpringSheet><CategoryModal zIndex={1100} /><DateModal zIndex={11000} /></SpringSheet>`,
        },
      ],
      {
        profile: {
          overrides: {
            uiHygiene: {
              sheetComponent: 'SpringSheet',
              sheetMinZIndex: 10000,
              modalPaths: ['src/features/'],
            },
          },
        },
      }
    );

    expect(res.violations.map(v => v.key)).toEqual([
      'MODAL_LOW_ZINDEX:src/features/recurring/BadForm.tsx:1100',
    ]);
  });

  it('flags dangerouslySetInnerHTML and locale key parity drift while ignoring Slavic plural forms', () => {
    const localeKeyMap = new Map([
      ['ru', new Map([['common', new Set(['ok', 'days_one', 'days_few', 'days_many', 'only_ru'])]])],
      ['en', new Map([['common', new Set(['ok', 'days_one', 'days_other'])]])],
    ]);
    const res = auditUiAndI18n(
      [
        {
          relPath: 'src/features/BadHtml.tsx',
          content: `<div dangerouslySetInnerHTML={{ __html: userInput }} />`,
        },
      ],
      { localeKeyMap }
    );
    expect(res.violations.map(v => v.key)).toEqual([
      'UI_UNSAFE_HTML:src/features/BadHtml.tsx',
      'I18N_LOCALE_PARITY:en:common:only_ru',
    ]);
  });
});
