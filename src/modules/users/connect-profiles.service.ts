import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/** A person's row in Pronttera Connect, which shares this project's logins. */
export interface ConnectProfile {
  userId: string;
  name: string;
  phone: string | null;
  department: string | null;
  role: string;
  /** Set only when a Connect admin deactivated them; their data is deleted 10 days later. */
  deactivatedAt: Date | null;
}

const SELECT_PROFILE = `
  SELECT p.user_id AS "userId",
         btrim(concat_ws(' ', p.first_name, p.last_name)) AS name,
         p.contact_number AS phone,
         p.department,
         p.role::text AS role,
         p.deactivated_at AS "deactivatedAt"
    FROM public.profiles p
    JOIN auth.users a ON a.id = p.user_id`;

/**
 * Reads Connect's profiles. Name, phone and active state are kept the same by
 * database triggers (`16_connect_profile_sync.sql`), not here. Where Connect isn't
 * installed (the test database) nobody has a profile.
 */
@Injectable()
export class ConnectProfilesService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  findById(userId: string): Promise<ConnectProfile | null> {
    return this.findOne('p.user_id = $1', userId);
  }

  findByEmail(email: string): Promise<ConnectProfile | null> {
    return this.findOne('lower(a.email) = lower($1)', email);
  }

  private async findOne(where: string, value: string): Promise<ConnectProfile | null> {
    const [{ installed }] = (await this.dataSource.query(
      `SELECT to_regclass('public.profiles') IS NOT NULL AS installed`,
    )) as { installed: boolean }[];
    if (!installed) return null;

    const rows = (await this.dataSource.query(`${SELECT_PROFILE} WHERE ${where} LIMIT 1`, [
      value,
    ])) as ConnectProfile[];
    return rows[0] ?? null;
  }
}

/** Their Connect job is Sales, so their login is this portal's to manage. */
export const isSalesOnly = (profile: ConnectProfile): boolean =>
  profile.department === 'Sales' && ['employee', 'intern'].includes(profile.role);
