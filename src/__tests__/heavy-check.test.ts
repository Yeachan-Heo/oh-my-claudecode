import { describe, expect, it } from 'vitest';
import { heavyCheckLabel } from '../../scripts/lib/heavy-check.mjs';

describe('heavyCheckLabel: heavy column of the table', () => {
  it.each([
    'vitest',
    'vitest run src/',
    'jest',
    'pytest',
    'pytest tests/',
    'phpunit',
    'rspec',
    'rspec spec/',
  ])('%s is heavy', (command) => {
    expect(heavyCheckLabel(command)).not.toBeNull();
  });

  it.each([
    ['npm test', 'npm test'],
    ['npm run build', 'npm build'],
    ['pnpm typecheck', 'pnpm typecheck'],
    ['yarn type-check', 'yarn type-check'],
    ['bun run tsc', 'bun tsc'],
    ['npm run test:unit', 'npm test:unit'],
    ['npm run build:prod', 'npm build:prod'],
    ['npm run test', 'npm test'],
    ['yarn build', 'yarn build'],
  ])('script in %s is heavy', (command, label) => {
    expect(heavyCheckLabel(command)).toBe(label);
  });

  it.each([
    ['tsc', 'tsc'],
    ['tsc --noEmit', 'tsc'],
    ['vue-tsc --noEmit', 'vue-tsc'],
  ])('%s is heavy', (command, label) => {
    expect(heavyCheckLabel(command)).toBe(label);
  });

  it.each([
    ['go test ./...', 'go test'],
    ['go build ./...', 'go build'],
    ['cargo test', 'cargo test'],
    ['cargo build', 'cargo build'],
    ['cargo check', 'cargo check'],
    ['cargo clippy', 'cargo clippy'],
    ['make', 'make'],
    ['make test', 'make test'],
    ['make build', 'make build'],
    ['mvn test', 'mvn test'],
    ['mvn build', 'mvn build'],
    ['mvn package', 'mvn package'],
    ['mvn verify', 'mvn verify'],
    ['gradle test', 'gradle test'],
    ['gradle build', 'gradle build'],
    ['gradle package', 'gradle package'],
    ['gradle verify', 'gradle verify'],
  ])('%s is heavy', (command, label) => {
    expect(heavyCheckLabel(command)).toBe(label);
  });
});

describe('heavyCheckLabel: light column of the table', () => {
  it.each([
    'vitest run src/a.test.ts',
    'jest src/a.spec.js',
    'jest src/a.test.js',
    'pytest tests/test_a.py',
    'pytest tests/test_a.py::test_x',
    'rspec spec/a_spec.rb',
    'rspec x_spec.rb:12',
    'phpunit tests/FooTest.php',
    'vitest run src/a_test.ts',
  ])('%s is light', (command) => {
    expect(heavyCheckLabel(command)).toBeNull();
  });

  it.each([
    'npm run test:watch',
    'npm run build:watch',
    'npm run dev',
    'npm run serve',
    'npm run ui',
    'npm start',
  ])('script in %s is light', (command) => {
    expect(heavyCheckLabel(command)).toBeNull();
  });

  it.each([
    'npm test src/a.test.ts',
    'npm run test:unit src/a.test.ts',
  ])('test script with a test file in %s is light', (command) => {
    expect(heavyCheckLabel(command)).toBeNull();
  });

  it.each(['tsc --version', 'tsc --init', 'tsc -w', 'vue-tsc -w'])('%s is light', (command) => {
    expect(heavyCheckLabel(command)).toBeNull();
  });

  it.each(['go test ./pkg/a', 'go build ./pkg/a'])('%s is light', (command) => {
    expect(heavyCheckLabel(command)).toBeNull();
  });

  it.each([
    'cargo test my_test',
    'cargo test -p core',
    'cargo build -p core',
    'cargo check --package core',
  ])('%s is light', (command) => {
    expect(heavyCheckLabel(command)).toBeNull();
  });

  it.each(['make lint', 'gradle clean', 'mvn clean', 'mvn help:effective-pom'])('%s is light', (command) => {
    expect(heavyCheckLabel(command)).toBeNull();
  });
});

describe('heavyCheckLabel: forms in the description', () => {
  it.each([
    ['python -m pytest', 'pytest'],
    ['python3 -m pytest', 'pytest'],
    ['./gradlew test', 'gradle test'],
    ['./mvnw verify', 'mvn verify'],
    ['npm --prefix app test', 'npm test'],
    ['pnpm -r test', 'pnpm test'],
    ['pnpm --filter web build', 'pnpm build'],
    ['npm -w app test', 'npm test'],
    ['jest --config config/jest.js', 'jest'],
    ['pytest tests/', 'pytest'],
    ['vitest run src/', 'vitest'],
    ['cd app && npm test', 'npm test'],
    ['npm test 2>&1 | tail -20', 'npm test'],
    ['npm run lint && npm test', 'npm test'],
    ['/usr/bin/pytest tests/', 'pytest'],
    ['make -j 8', 'make'],
    ['npm run -s build', 'npm build'],
    ['npm run -w app test', 'npm test'],
    ['timeout -k 5 600 npm test', 'npm test'],
  ])('%s is heavy with label %s', (command, label) => {
    expect(heavyCheckLabel(command)).toBe(label);
  });

  it.each([
    ['npx vitest run src/', 'vitest'],
    ['poetry run pytest', 'pytest'],
    ['bundle exec rspec', 'rspec'],
    ['uv run pytest tests/', 'pytest'],
    ['pnpm exec vitest run src/', 'vitest'],
    ['bunx vitest run', 'vitest'],
    ['timeout 300 npm test', 'npm test'],
    ['FOO=1 npm test', 'npm test'],
    ['pytest -k test_a.py', 'pytest'],
    ['cargo test -- --nocapture', 'cargo test'],
    ['make test lint', 'make test'],
  ])('%s is heavy with label %s', (command, label) => {
    expect(heavyCheckLabel(command)).toBe(label);
  });

  it('npx vitest run src/a.test.ts is light', () => {
    expect(heavyCheckLabel('npx vitest run src/a.test.ts')).toBeNull();
  });

  it('a value of a test option is no test file', () => {
    expect(heavyCheckLabel('jest -t name src/a.test.js')).toBeNull();
    expect(heavyCheckLabel('pytest -m unit tests/test_a.py')).toBeNull();
  });

  it('a multi-line command takes the first heavy line', () => {
    expect(heavyCheckLabel('npm run lint\nnpm test')).toBe('npm test');
    expect(heavyCheckLabel('npm run build\nnpm test')).toBe('npm build');
  });

  it.each([
    'vitest --watch',
    'vitest watch',
    'vitest dev',
    'jest --watchAll',
    'vitest --ui',
    'vitest --list',
    'pytest --help',
    'npm test -- --watch',
    'vitest -w',
    'jest -w',
    'tsc -w',
    'omc queue',
    'omc queue run -- npm test',
    'npm run dev',
  ])('%s is light', (command) => {
    expect(heavyCheckLabel(command)).toBeNull();
  });

  it.each(['echo npm test', 'echo $(npm test)', '(cd app && npm test)', 'if true; then npm test; fi', 'npm test <<EOF\nx\nEOF', 'npm test {a,-b}', ''])(
    'unreadable or light %j gives null',
    (command) => {
      expect(heavyCheckLabel(command)).toBeNull();
    },
  );

  it('the label names the program and its script, not the other arguments', () => {
    expect(heavyCheckLabel('npm test -- --reporter verbose extra-arg')).toBe('npm test');
    expect(heavyCheckLabel('vitest run src/ --reporter verbose')).toBe('vitest');
  });
});

describe('heavyCheckLabel: options with values', () => {
  it.each([
    ['npm test -- --watchAll false', 'npm test'],
    ['npm test -- --watchAll=false', 'npm test'],
    ['pnpm -w test', 'pnpm test'],
    ['pnpm -w build', 'pnpm build'],
    ['make -j clean build', 'make build'],
    ['make -j 8 test', 'make test'],
    ['timeout --signal KILL 60 npm test', 'npm test'],
    ['timeout --kill-after 5 600 npm test', 'npm test'],
    ['timeout --kill-after=5 600 npm test', 'npm test'],
    ['timeout -s KILL 60 npm test', 'npm test'],
  ])('%s is heavy with label %s', (command, label) => {
    expect(heavyCheckLabel(command)).toBe(label);
  });

  it.each(['npm test -- --watchAll', 'npm test -- --watchAll --reporter verbose', 'make -j clean', 'make -j lint', 'pnpm -w lint'])(
    '%s is light',
    (command) => {
      expect(heavyCheckLabel(command)).toBeNull();
    },
  );
});
