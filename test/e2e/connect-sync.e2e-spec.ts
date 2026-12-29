import { randomUUID } from 'node:crypto';

import { readSqlFile, SQL_FILE } from '../../src/database/migrations/sql-file.helper';
import { ApiClient } from '../support/api-client';
import { Harness, startHarness } from '../support/harness';

/**
 * Pronttera Connect shares the Supabase project and keeps its own profile per login.
 * The part of its schema the sync touches is rebuilt here: the enum role, the phone
 * check, the trigger that makes a bare profile for every login, and the cascade.
 */
const CONNECT_SCHEMA = `
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, email text NOT NULL, raw_user_meta_data jsonb);
  CREATE TYPE public.app_role AS ENUM ('admin', 'manager', 'employee', 'intern', 'team_lead');
  CREATE TABLE public.profiles (
    user_id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
    email text NOT NULL,
    first_name text NOT NULL,
    last_name text NOT NULL,
    role public.app_role NOT NULL,
    department text,
    contact_number text CHECK (contact_number IS NULL OR contact_number ~ '^\\d{10}$'),
    is_active boolean NOT NULL DEFAULT true,
    deactivated_at timestamptz
  );
  CREATE FUNCTION public.handle_new_user() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    INSERT INTO public.profiles (user_id, email, first_name, last_name, role)
    VALUES (NEW.id, NEW.email,
            COALESCE(NEW.raw_user_meta_data->>'first_name', 'New'),
            COALESCE(NEW.raw_user_meta_data->>'last_name', 'User'), 'intern');
    RETURN NEW;
  END $$;
  CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();`;

describe('Pronttera Connect sync (e2e)', () => {
  let harness: Harness;
  let api: ApiClient;
  let admin: ApiClient;
  const legacyId = randomUUID();
  const editedId = randomUUID();

  const profile = async (id: string): Promise<any> =>
    (await harness.db.query('SELECT * FROM public.profiles WHERE user_id = $1', [id])).rows[0];
  const salesUser = async (id: string): Promise<any> =>
    (await harness.db.query('SELECT * FROM sales.users WHERE id = $1', [id])).rows[0];
  const connect = (sql: string, id: string) =>
    harness.db.query(`UPDATE public.profiles SET ${sql} WHERE user_id = $1`, [id]);

  /** Someone who joined through Connect, with a login and a complete profile. */
  const connectPerson = async (
    first: string,
    email: string,
    role = 'employee',
    department = 'Tech',
  ): Promise<string> => {
    const id = randomUUID();
    harness.supabase.addUser(email, 'connect-pass-1', id);
    await harness.db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
    await harness.db.query(
      `UPDATE public.profiles SET first_name = $2, last_name = 'Shah', role = $3::public.app_role,
              department = $4, contact_number = '9811111111' WHERE user_id = $1`,
      [id, first, role, department],
    );
    return id;
  };

  const addRep = async (name: string, email: string, phone?: string): Promise<string> => {
    const res = await admin.post('/users', { name, email, role: 'sales_person', phone });
    expect(res.status).toBe(201);
    return res.body.data.id;
  };

  beforeAll(async () => {
    harness = await startHarness();
    api = new ApiClient(harness.baseUrl);
    admin = api.as(await harness.supabase.accessToken(harness.superAdminId));
    await harness.db.exec(CONNECT_SCHEMA);

    // Two people from before the sync: one never filled in, one tidied up in Connect.
    for (const [id, email] of [
      [legacyId, 'legacy@x.in'],
      [editedId, 'edited@x.in'],
    ]) {
      await harness.db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
      await harness.db.query(
        `INSERT INTO sales.users (id, name, email, role, phone)
         VALUES ($1, 'Asha  Rani Patil', $2, 'sales_person', '9822222222')`,
        [id, email],
      );
    }
    // Written before the insert trigger could see a profile, as on the live database.
    await connect(
      `first_name = 'New', last_name = 'User', role = 'intern', department = NULL, contact_number = NULL`,
      legacyId,
    );
    await connect(
      `first_name = 'Asha', last_name = 'P', role = 'manager', department = 'Sales', contact_number = NULL`,
      editedId,
    );

    const sync = readSqlFile(SQL_FILE.CONNECT_PROFILE_SYNC);
    await harness.db.exec(sync);
    await harness.db.exec(sync); // safe to run twice

    harness.supabase.onUserCreated = async (user, data) => {
      await harness.db.query('INSERT INTO auth.users VALUES ($1, $2, $3)', [
        user.id,
        user.email,
        JSON.stringify(data),
      ]);
    };
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('fills in people added before the sync, and leaves edited profiles alone', async () => {
    expect(await profile(legacyId)).toMatchObject({
      first_name: 'Asha',
      last_name: 'Rani Patil',
      contact_number: '9822222222',
      department: 'Sales',
      role: 'employee',
    });
    expect(await profile(editedId)).toMatchObject({ last_name: 'P', role: 'manager' });
  });

  it('a new sales rep is a complete Employee in Sales on Connect', async () => {
    const id = await addRep('Ravi Kumar', 'ravi@x.in', '9876543210');
    expect(await profile(id)).toMatchObject({
      first_name: 'Ravi',
      last_name: 'Kumar',
      email: 'ravi@x.in',
      contact_number: '9876543210',
      department: 'Sales',
      role: 'employee',
      is_active: true,
    });
  });

  it('a single-word name does not become "User"', async () => {
    const id = await addRep('Madhuri', 'madhuri@x.in');
    expect(await profile(id)).toMatchObject({ first_name: 'Madhuri', last_name: '' });
  });

  it('name and phone edits reach the other portal, whichever side made them', async () => {
    const id = await addRep('Neha Joshi', 'neha@x.in');
    await admin.patch(`/users/${id}`, { name: 'Neha Joshi Rao', phone: '9000000001' });
    expect(await profile(id)).toMatchObject({
      first_name: 'Neha',
      last_name: 'Joshi Rao',
      contact_number: '9000000001',
    });

    await connect(`first_name = 'Mary Ann', last_name = 'Lee', contact_number = '9000000002'`, id);
    expect(await salesUser(id)).toMatchObject({ name: 'Mary Ann Lee', phone: '9000000002' });
    expect(await profile(id)).toMatchObject({ first_name: 'Mary Ann', last_name: 'Lee' });

    // Not a mobile Sales accepts: Connect's own edit must still go through.
    await connect(`contact_number = '2012345678'`, id);
    expect((await salesUser(id)).phone).toBe('9000000002');
  });

  it('a role change on either side stays on that side', async () => {
    const id = await addRep('Omkar Rane', 'omkar@x.in');
    await admin.patch(`/users/${id}/role`, { role: 'moderator' });
    expect((await profile(id)).role).toBe('employee');
    await connect(`role = 'manager'`, id);
    expect((await salesUser(id)).role).toBe('moderator');
  });

  it('leaving Sales hides them in Connect without starting its 10-day deletion', async () => {
    const id = await addRep('Tara Sen', 'tara@x.in');
    expect((await admin.post(`/users/${id}/deactivate`)).status).toBe(200);
    expect(await profile(id)).toMatchObject({ is_active: false, deactivated_at: null });
    expect((await admin.post(`/users/${id}/reactivate`)).status).toBe(200);
    expect((await profile(id)).is_active).toBe(true);
  });

  it('a deactivation in Connect applies in Sales and cannot be undone there', async () => {
    const id = await addRep('Kiran Das', 'kiran@x.in');
    await connect(`is_active = false, deactivated_at = now()`, id);
    expect((await salesUser(id)).is_active).toBe(false);
    expect((await admin.post(`/users/${id}/reactivate`)).status).toBe(409);
    await connect(`is_active = true, deactivated_at = NULL`, id);
    expect((await salesUser(id)).is_active).toBe(true);
  });

  it('deleting from Sales keeps the login and the Connect record; they can be added again', async () => {
    const id = await addRep('Zoya Ali', 'zoya@x.in');
    expect((await admin.post(`/users/${id}/delete`, {})).status).toBe(200);
    expect(harness.supabase.users.has(id)).toBe(true);
    expect(await profile(id)).toMatchObject({
      first_name: 'Zoya',
      last_name: 'Ali',
      email: 'zoya@x.in',
      is_active: false,
      deactivated_at: null,
    });

    const again = await admin.post('/users', {
      name: 'Zoya Ali',
      email: 'zoya@x.in',
      role: 'sales_person',
    });
    expect(again.status).toBe(201);
    expect(again.body.data).toMatchObject({ id, name: 'Zoya Ali', isActive: true });
    expect((await profile(id)).is_active).toBe(true);
  });

  describe('someone who already works in Connect', () => {
    let devId: string;

    it('is added by the sales head to the same login, without an invite', async () => {
      devId = await connectPerson('Farhan', 'farhan@x.in');
      const res = await admin.post('/users', {
        name: 'F Shah',
        email: 'farhan@x.in',
        role: 'moderator',
      });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        id: devId,
        name: 'Farhan Shah',
        phone: '9811111111',
        invitePending: false,
      });
      expect(harness.supabase.emails.some((mail) => mail.to === 'farhan@x.in')).toBe(false);
      expect(await profile(devId)).toMatchObject({ department: 'Tech', role: 'employee' });

      const login = await api.post('/auth/login', {
        email: 'farhan@x.in',
        password: 'connect-pass-1',
      });
      expect(login.status).toBe(200);
    });

    it('cannot be added by a sales manager', async () => {
      await connectPerson('Gita', 'gita@x.in');
      const manager = api.as(await harness.supabase.accessToken(devId));
      const res = await manager.post('/users', {
        name: 'Gita',
        email: 'gita@x.in',
        role: 'sales_person',
      });
      expect(res.status).toBe(403);
    });

    it('cannot have their login taken over from Sales', async () => {
      const bossId = await connectPerson('Hema', 'hema@x.in', 'admin', 'Sales');
      await admin.post('/users', { name: 'Hema', email: 'hema@x.in', role: 'sales_person' });
      for (const id of [devId, bossId]) {
        expect((await admin.post(`/users/${id}/reset-link`)).status).toBe(403);
        expect((await admin.patch(`/users/${id}/email`, { email: 'evil@x.in' })).status).toBe(403);
      }
    });

    it('keeps working in Connect after leaving Sales', async () => {
      expect((await admin.post(`/users/${devId}/deactivate`)).status).toBe(200);
      expect((await profile(devId)).is_active).toBe(true);
      expect((await admin.post(`/users/${devId}/delete`, {})).status).toBe(200);
      expect(await profile(devId)).toMatchObject({ is_active: true, first_name: 'Farhan' });
    });

    it('is refused while deactivated in Connect', async () => {
      const id = await connectPerson('Isha', 'isha@x.in');
      await connect(`is_active = false, deactivated_at = now()`, id);
      const res = await admin.post('/users', {
        name: 'Isha',
        email: 'isha@x.in',
        role: 'sales_person',
      });
      expect(res.status).toBe(409);
      expect(await salesUser(id)).toBeUndefined();
    });
  });

  it('an email change in Sales reaches Connect', async () => {
    const id = await addRep('Lata Bose', 'lata@x.in');
    expect((await admin.patch(`/users/${id}/email`, { email: 'lata.b@x.in' })).status).toBe(200);
    expect((await profile(id)).email).toBe('lata.b@x.in');
  });
});
