import { useEffect, useRef, useState } from 'react';
import type { Project, Role } from './types';
import { personName, useStore } from './store';
import { Avatar, AvatarStack } from './ui';

/** People button for a project tile: see who's on it and (owner) share with someone — no need to open the editor. */
export function PeopleMenu({ project }: { project: Project }) {
  const { data, actions, toast, offline } = useStore();
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<Role>('editor');
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const isOwner = project.myRole === 'owner' && !offline;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    requestAnimationFrame(() => input.current?.focus());
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const share = async () => {
    const name = username.trim();
    if (!name) return;
    setBusy(true);
    try {
      await actions.addMember(project.id, name, role);
      toast(`Shared ${project.name} with ${name.replace(/^@+/, '')}`, 'good');
      setUsername('');
    } catch {
      /* toast already shown */
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="people-menu" ref={root}>
      <button
        className={`people-trigger ${open ? 'open' : ''}`}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={`People on ${project.name}`}
        title={isOwner ? 'Share this project' : 'People on this project'}
      >
        <AvatarStack data={data} ids={project.members.map((m) => m.userId)} max={3} />
        {isOwner && <span className="people-plus" aria-hidden="true">+</span>}
      </button>
      {open && (
        <div className="people-pop" role="dialog" aria-label={`People on ${project.name}`}>
          <div className="people-pop-head">
            <strong>People</strong>
            <span className="muted small">{project.members.length} on this project</span>
          </div>
          <ul className="people-list">
            {project.members.map((m) => (
              <li key={m.userId}>
                <Avatar data={data} userId={m.userId} size={26} />
                <span className="people-name">
                  {personName(data, m.userId)}
                  <span className="small muted">{m.username}</span>
                </span>
                {m.role === 'owner' ? (
                  <span className="chip info">Owner</span>
                ) : isOwner ? (
                  <>
                    <select className="role-select" value={m.role} onChange={(e) => actions.updateMember(project.id, m.userId, { role: e.target.value as Role })} aria-label={`Role for ${m.displayName}`}>
                      <option value="editor">Editor</option>
                      <option value="viewer">Viewer</option>
                    </select>
                    <button className="icon-btn" aria-label={`Remove ${m.displayName}`} onClick={() => confirm(`Remove ${m.displayName} from ${project.name}?`) && actions.removeMember(project.id, m.userId)}>
                      ×
                    </button>
                  </>
                ) : (
                  <span className="chip">{m.role === 'editor' ? 'Editor' : 'Viewer'}</span>
                )}
              </li>
            ))}
          </ul>
          {isOwner ? (
            <form
              className="people-invite"
              onSubmit={(e) => {
                e.preventDefault();
                share();
              }}
            >
              <input
                ref={input}
                placeholder="Username or email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
              <div className="people-invite-row">
                <select value={role} onChange={(e) => setRole(e.target.value as Role)} aria-label="Access">
                  <option value="editor">Can edit</option>
                  <option value="viewer">Can view</option>
                </select>
                <button className="btn primary" type="submit" disabled={!username.trim() || busy}>
                  {busy ? 'Sharing…' : 'Share'}
                </button>
              </div>
              <p className="hint">They need an account first. Their username is shown in their Account menu.</p>
            </form>
          ) : (
            <p className="hint people-note">Only the owner can add people.</p>
          )}
        </div>
      )}
    </div>
  );
}
