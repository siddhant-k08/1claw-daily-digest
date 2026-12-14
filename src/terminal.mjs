const USE_COLOR = process.env.NO_COLOR === undefined;

const ANSI = {
  reset: USE_COLOR ? '\x1b[0m' : '',
  bold: USE_COLOR ? '\x1b[1m' : '',
  dim: USE_COLOR ? '\x1b[2m' : '',
  red: USE_COLOR ? '\x1b[1;31m' : '',
  white: USE_COLOR ? '\x1b[1;37m' : '',
  green: USE_COLOR ? '\x1b[32m' : '',
  yellow: USE_COLOR ? '\x1b[33m' : '',
  cyan: USE_COLOR ? '\x1b[36m' : '',
  magenta: USE_COLOR ? '\x1b[35m' : '',
};

/**
 * Print the 1Claw ASCII banner with a red "1" and white "Claw".
 */
export function printBanner() {
  const lines = [
    ['  __ ', '   ____ _                 '],
    [' /_ |', '  / ___| | __ ___      __ '],
    ['  | |', ' | |   | |/ _` \\ \\ /\\ / / '],
    ['  | |', ' | |___| | (_| |\\ V  V /  '],
    ['  |_|', '  \\____|_|\\__,_| \\_/\\_/   '],
  ];

  console.log('');
  for (const [onePart, clawPart] of lines) {
    console.log(`${ANSI.red}${onePart}${ANSI.white}${clawPart}${ANSI.reset}`);
  }
  console.log(
    `${ANSI.cyan}  Daily Digest${ANSI.reset} ${ANSI.dim}| HSM-backed secrets at runtime via 1Claw${ANSI.reset}\n`
  );
}

/**
 * In-process secret registry that masks registered secret values in text
 * and emits GitHub Actions ::add-mask:: directives when running in CI.
 */
export class SecretMasker {
  #secrets = new Set();

  /**
   * Register a secret string so it is never printed in plaintext.
   * @param {string | undefined | null} value
   */
  register(value) {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length < 4) return;
    if (this.#secrets.has(trimmed)) return;

    this.#secrets.add(trimmed);
    if (process.env.GITHUB_ACTIONS === 'true') {
      process.stdout.write(`::add-mask::${trimmed}\n`);
    }
  }

  /**
   * Mask every registered secret inside a string.
   * @param {unknown} input
   * @returns {string}
   */
  mask(input) {
    let text = typeof input === 'string' ? input : String(input ?? '');
    if (this.#secrets.size === 0) return text;

    const sorted = [...this.#secrets].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (text.includes(secret)) {
        text = text.split(secret).join('[MASKED]');
      }
    }
    return text;
  }

  /**
   * Return the registered secret values (used strictly by leak verification).
   * @returns {string[]}
   */
  values() {
    return [...this.#secrets];
  }
}

/**
 * Create masked, colorized logging helpers bound to a SecretMasker.
 * @param {SecretMasker} masker
 */
export function createLogger(masker) {
  return {
    step(label, message) {
      console.log(`${ANSI.cyan}[${label}]${ANSI.reset} ${masker.mask(message)}`);
    },
    info(message) {
      console.log(`${ANSI.dim}${masker.mask(message)}${ANSI.reset}`);
    },
    success(message) {
      console.log(`${ANSI.green}[OK]${ANSI.reset} ${masker.mask(message)}`);
    },
    warn(message) {
      console.warn(`${ANSI.yellow}[WARN]${ANSI.reset} ${masker.mask(message)}`);
    },
    error(message) {
      console.error(`${ANSI.red}[ERROR]${ANSI.reset} ${masker.mask(message)}`);
    },
    counter(count, note = '') {
      const suffix = note ? ` ${ANSI.dim}(${masker.mask(note)})${ANSI.reset}` : '';
      console.log(
        `\n${ANSI.magenta}[1Claw Usage]${ANSI.reset} ${ANSI.bold}${count}${ANSI.reset} API request(s) made this run${suffix}`
      );
    },
  };
}
