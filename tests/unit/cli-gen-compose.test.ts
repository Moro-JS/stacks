import { describe, expect, test } from '@jest/globals';
import { dbProvider, feature, project } from './helpers/cli-project.js';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { genCompose } from '../../src/cli/gen/index.js';

describe('genCompose', () => {
  test('postgres', async () => {
    const p = await project({ synthetic: [dbProvider('postgres'), feature('plain')] });
    const yaml = genCompose(p)['deploy/compose.yaml'];
    expect(yaml).toContain('name: "my-app"');
    expect(yaml).toContain('  "postgres":\n    image: "postgres:17"');
    expect(yaml).toContain('      "POSTGRES_USER": "app"');
    expect(yaml).toContain('      - "5432:5432"');
    expect(yaml).toContain('test: ["CMD-SHELL", "pg_isready -U app -d app"]');
    expect(yaml).toContain('      - "postgres-data:/var/lib/postgresql/data"');
    expect(yaml).toContain('volumes:\n  "postgres-data": {}');
  });

  test('mysql', async () => {
    const p = await project({ database: 'mysql', synthetic: [dbProvider('mysql')] });
    const yaml = genCompose(p)['deploy/compose.yaml'];
    expect(yaml).toContain('image: "mysql:8.4"');
    expect(yaml).toContain('"3306:3306"');
    expect(yaml).toContain('"mysql-data:/var/lib/mysql"');
    expect(yaml).toContain('mysqladmin ping -h 127.0.0.1 -uroot -papp --silent');
  });

  test('no providers gives an empty services map', async () => {
    const p = await project();
    expect(genCompose(p)['deploy/compose.yaml']).toMatch(
      /^# Generated.*\nname: "my-app"\nservices: \{\}\n$/
    );
  });

  const redisProvider = (name: string, slot: string, image = 'redis:7') =>
    feature(name, {
      kind: 'provider',
      slot,
      provides: [slot],
      services: {
        redis: {
          image,
          port: 6379,
          healthcheck: 'redis-cli ping',
          publishes: { REDIS_URL: 'redis://{host}:{port}' },
        },
      },
    });

  test('identical declarations of one service emit it once', async () => {
    const p = await project({
      synthetic: [redisProvider('cache-redis', 'cache'), redisProvider('pubsub-redis', 'pubsub')],
    });
    const yaml = genCompose(p)['deploy/compose.yaml'];
    expect(yaml.match(/^ {2}"redis":/gm)).toHaveLength(1);
  });

  test('different declarations of one service name both providers and the field', async () => {
    const p = await project({
      synthetic: [
        redisProvider('cache-redis', 'cache'),
        redisProvider('pubsub-redis', 'pubsub', 'redis:6'),
      ],
    });
    expect(() => genCompose(p)).toThrow(
      /"cache-redis" and "pubsub-redis" both declare the service "redis" and differ in "image"/
    );
  });

  test('derives a valid project name', async () => {
    const p = await project();
    p.stack.name = '@Scope/My App!';
    expect(genCompose(p)['deploy/compose.yaml']).toContain('name: "scope-my-app"');
  });
});
