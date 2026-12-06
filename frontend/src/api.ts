export type UserRole =
  | 'CANDIDATE'
  | 'CONTROLLER'
  | 'FINANCE'
  | 'SCANNER'
  | 'EXPERT'
  | 'HELPDESK'
  | 'DEPARTMENT';

export interface AuthUser {
  userId: number;
  email: string;
  role: UserRole;
  fullName: string;
  applicationId?: number;
  rollNumber?: string;
  departmentId?: number;
  authMethod: 'PASSWORD' | 'PASSKEY_WEBAUTHN';
}

export async function apiFetch<T = any>(
  url: string,
  options: RequestInit = {},
  token?: string | null
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { ...options, headers, credentials: 'include' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}
