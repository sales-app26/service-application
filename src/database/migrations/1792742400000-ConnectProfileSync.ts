import { MigrationInterface, QueryRunner } from 'typeorm';

import { runSqlFile, SQL_FILE } from './sql-file.helper';

/** The same name, phone and active state here and in Pronttera Connect (`16_connect_profile_sync.sql`). */
export class ConnectProfileSync1792742400000 implements MigrationInterface {
  name = 'ConnectProfileSync1792742400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await runSqlFile(queryRunner, SQL_FILE.CONNECT_PROFILE_SYNC);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await runSqlFile(queryRunner, SQL_FILE.CONNECT_PROFILE_SYNC_DOWN);
  }
}
