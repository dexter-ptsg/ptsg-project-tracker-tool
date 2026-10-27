import { FormEvent, useState } from 'react';
import type { Session } from './store';

export function Logo() {
  return (
    <span className="logo" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="18" height="18">
        <rect x="3" y="3" width="7.5" height="7.5" rx="2" fill="currentColor" />
        <rect x="13.5" y="3" width="7.5" height="7.5" rx="2" fill="currentColor" opacity=".55" />
        <rect x="3" y="13.5" width="7.5" height="7.5" rx="2" fill="currentColor" opacity=".55" />
        <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2" fill="currentColor" opacity=".3" />
      </svg>
    </span>
  );
}

function Ambient() {
  return (
    <div className="ambient" aria-hidden="true">
      <span className="blob b1" />
      <span className="blob b2" />
      <span className="blob b3" />
    </div>
  );
}

export function Login({ session }: { session: Session }) {
  const [mode, setMode] = useState<'signin' | 'register'>('signin');
  const [form, setForm] = useState({ username: '', password: '', displayName: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (session.phase === 'loading') {
    return (
      <div className="auth-shell">
        <Ambient />
        <div className="auth-loading">
          <Logo />
        </div>
      </div>
    );
  }

  if (session.phase === 'unreachable') {
    return (
      <div className="auth-shell">
        <Ambient />
        <div className="auth-card">
          <Logo />
          <h1>Can't reach the server</h1>
          <p className="muted">Check your connection, then try again.</p>
          <button className="btn primary wide" onClick={session.retry}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (mode === 'signin') await session.login(form.username, form.password);
      else await session.register(form.username, form.password, form.displayName);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <Ambient />
      <form className="auth-card" onSubmit={submit}>
        <Logo />
        <h1>{mode === 'signin' ? 'Sign in to Tracker' : 'Create your account'}</h1>
        <p className="muted">{mode === 'signin' ? 'Plan, forecast and share your projects.' : 'Others can share projects with you by your username.'}</p>
        {mode === 'register' && (
          <label>
            Your name
            <input autoComplete="name" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} placeholder="e.g. Alex Morgan" />
          </label>
        )}
        <label>
          Username
          <input
            autoFocus
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={form.username}
            onChange={(e) => setForm({ ...form, username: e.target.value })}
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
          {mode === 'register' && <span className="hint">At least 8 characters.</span>}
        </label>
        {error && <div className="auth-error" role="alert">{error}</div>}
        <button className="btn primary wide" type="submit" disabled={busy || !form.username || !form.password}>
          {busy ? 'Please wait…' : mode === 'signin' ? 'Sign in' : 'Create account'}
        </button>
        {session.signupOpen && (
          <button
            type="button"
            className="btn ghost wide"
            onClick={() => {
              setMode(mode === 'signin' ? 'register' : 'signin');
              setError('');
            }}
          >
            {mode === 'signin' ? 'New here? Create an account' : 'Have an account? Sign in'}
          </button>
        )}
      </form>
    </div>
  );
}
