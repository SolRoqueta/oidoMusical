import { useState, useEffect, useCallback, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import AdminReports from "../components/AdminReports";
import AdminRecognitionUsage from "../components/AdminRecognitionUsage";
import AdminModeration from "../components/AdminModeration";
import ConfirmDialog from "../components/ConfirmDialog";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

// FastAPI returns `detail` as a string for HTTPException, or as a list of
// objects for validation errors (422). Turn either into a readable message.
async function readErrorMessage(res, fallback) {
  try {
    const data = await res.json();
    if (typeof data.detail === "string") return data.detail;
    if (Array.isArray(data.detail) && data.detail.length > 0) {
      return data.detail.map((d) => d.msg).filter(Boolean).join(". ") || fallback;
    }
  } catch {
    // Response wasn't JSON.
  }
  return fallback;
}

export default function Admin() {
  const { token, user: currentUser } = useAuth();
  const navigate = useNavigate();
  const [users, setUsers] = useState(null);
  const [error, setError] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [statusMsg, setStatusMsg] = useState("");
  const headingRef = useRef(null);
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState({});
  const [saving, setSaving] = useState(false);
  const editInputRef = useRef(null);
  const editBtnRefs = useRef({});
  const returnFocusIdRef = useRef(null);
  const [userToDelete, setUserToDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [roleChange, setRoleChange] = useState(null); // { user, body } waiting for confirmation before saving
  const [retrying, setRetrying] = useState(false);

  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const fetchUsers = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/admin/users`, { headers });
      if (!res.ok) throw new Error("Error al cargar usuarios");
      setUsers(await res.json());
      setLoadError(null);
      return true;
    } catch {
      setLoadError("No se pudieron cargar los usuarios. Revisá tu conexión.");
      return false;
    }
  }, [token]);

  // The button stays mounted (and the error visible) until the retry succeeds;
  // then it unmounts, so the focus goes to the heading first.
  const retryLoad = async () => {
    if (retrying) return;
    setRetrying(true);
    const ok = await fetchUsers();
    setRetrying(false);
    if (ok) headingRef.current?.focus();
  };

  // Clear first so repeating the same message is announced again.
  const announce = (msg) => {
    setStatusMsg("");
    setTimeout(() => setStatusMsg(msg), 50);
  };

  useEffect(() => {
    fetchUsers();
  }, [fetchUsers]);

  useEffect(() => {
    if (editingId !== null) {
      editInputRef.current?.focus();
    } else if (returnFocusIdRef.current !== null) {
      editBtnRefs.current[returnFocusIdRef.current]?.focus();
      returnFocusIdRef.current = null;
    }
  }, [editingId]);

  // Drops the row right away (even if the refresh below fails), so when the
  // dialog closes its opener is gone and the focus goes to the heading.
  const handleDelete = async () => {
    const { id } = userToDelete;
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch(`${API_URL}/admin/users/${id}`, { method: "DELETE", headers });
      if (!res.ok) throw new Error(await readErrorMessage(res, "No se pudo eliminar el usuario"));
      announce("Usuario eliminado");
      setUsers((prev) => prev.filter((u) => u.id !== id));
      fetchUsers();
    } catch (e) {
      setError(e.message);
    } finally {
      setDeleting(false);
      setUserToDelete(null);
    }
  };

  const isSelf = (u) => currentUser != null && u.id === currentUser.id;

  const startEdit = (user) => {
    setError(null);
    setEditingId(user.id);
    setEditForm({ username: user.username, email: user.email, role: user.role });
  };

  const cancelEdit = () => {
    returnFocusIdRef.current = editingId;
    setEditingId(null);
    setEditForm({});
  };

  const handleUpdate = async (original) => {
    // Send only what changed: the backend rejects role changes it doesn't allow
    // (e.g. an admin changing their own role), so never resend unchanged fields.
    const body = {};
    const username = editForm.username.trim();
    const email = editForm.email.trim();
    if (username !== original.username) body.username = username;
    if (email !== original.email) body.email = email;
    if (!isSelf(original) && editForm.role !== original.role) body.role = editForm.role;

    if (Object.keys(body).length === 0) {
      cancelEdit();
      return;
    }

    // A role change is confirmed on Guardar, never on the select's change (WCAG 3.2.2).
    if (body.role) {
      setRoleChange({ user: original, body });
      return;
    }
    await saveUpdate(original, body);
  };

  const saveUpdate = async (original, body) => {
    setError(null);
    setSaving(true);
    try {
      const res = await fetch(`${API_URL}/admin/users/${original.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(await readErrorMessage(res, "No se pudo actualizar el usuario"));
      cancelEdit();
      announce("Usuario actualizado");
      fetchUsers();
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
      // Same render as cancelEdit on success, so the edit button (not the dialog's fallback) gets the focus.
      setRoleChange(null);
    }
  };

  const confirmRoleChange = () => saveUpdate(roleChange.user, roleChange.body);

  const canOpenDetail = (u) => editingId !== u.id && u.role !== "admin";

  const formatDate = (timestamp) => {
    const date = new Date(timestamp);
    return date.toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" });
  };

  return (
    <div className="admin-page">
      <div className="admin-header">
        <h1 ref={headingRef} tabIndex={-1} className="admin-title">Gestión de Usuarios</h1>
      </div>

      <p className="sr-only" role="status">{statusMsg}</p>
      <div role="alert">
        {(error || loadError) && <p className="auth-error">{error || loadError}</p>}
      </div>
      {loadError && (
        <button type="button" className="admin-btn admin-btn-edit admin-report-btn" onClick={retryLoad} aria-disabled={retrying || undefined}>
          {retrying ? "Reintentando…" : "Reintentar"}
        </button>
      )}

      <div className="admin-table-wrapper" tabIndex={0} role="region" aria-label="Usuarios">
        <table className="admin-table">
          <caption className="sr-only">Usuarios registrados</caption>
          <thead>
            <tr>
              <th>ID</th>
              <th>Usuario</th>
              <th>Email</th>
              <th>Rol</th>
              <th>Registro</th>
              <th>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {users === null && !loadError && (
              <tr>
                <td colSpan={6}>
                  <span className="status loading" role="status">Cargando usuarios…</span>
                </td>
              </tr>
            )}
            {users === null && loadError && (
              <tr>
                <td colSpan={6}>No se pudieron cargar los usuarios.</td>
              </tr>
            )}
            {users?.length === 0 && (
              <tr>
                <td colSpan={6}>No hay usuarios</td>
              </tr>
            )}
            {users?.map((u) => (
              <tr
                key={u.id}
                className={canOpenDetail(u) ? "admin-row-clickable" : undefined}
                onClick={() => { if (canOpenDetail(u)) navigate(`/admin/user/${u.id}`); }}
              >
                {editingId === u.id ? (
                  <>
                    <td>{u.id}</td>
                    <td>
                      <input
                        ref={editInputRef}
                        className="admin-edit-input"
                        aria-label={`Nombre de usuario de ${u.username}`}
                        value={editForm.username}
                        onChange={(e) => setEditForm({ ...editForm, username: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        className="admin-edit-input"
                        type="email"
                        autoComplete="off"
                        aria-label={`Email de ${u.username}`}
                        value={editForm.email}
                        onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                      />
                    </td>
                    <td>
                      {!isSelf(u) ? (
                        <select
                          className="admin-edit-input"
                          aria-label={`Rol de ${u.username}`}
                          value={editForm.role}
                          onChange={(e) => setEditForm({ ...editForm, role: e.target.value })}
                        >
                          <option value="user">user</option>
                          <option value="admin">admin</option>
                        </select>
                      ) : (
                        <span className={`admin-role ${u.role}`}>{u.role}</span>
                      )}
                    </td>
                    <td>{formatDate(u.createdAt)}</td>
                    <td className="admin-actions">
                      <button className="admin-btn admin-btn-save" onClick={() => handleUpdate(u)} disabled={saving} title="Guardar" aria-label={`Guardar cambios de ${u.username}`}>
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                          <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
                        </svg>
                      </button>
                      <button className="admin-btn admin-btn-cancel" onClick={cancelEdit} title="Cancelar" aria-label="Cancelar edición">
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                          <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
                        </svg>
                      </button>
                    </td>
                  </>
                ) : (
                  <>
                    <td>{u.id}</td>
                    <td>
                      {u.role !== "admin" ? (
                        <Link to={`/admin/user/${u.id}`} onClick={(e) => e.stopPropagation()}>
                          {u.username}
                        </Link>
                      ) : (
                        u.username
                      )}
                    </td>
                    <td>{u.email}</td>
                    <td><span className={`admin-role ${u.role}`}>{u.role}</span></td>
                    <td>{formatDate(u.createdAt)}</td>
                    <td className="admin-actions" onClick={(e) => e.stopPropagation()}>
                      <button ref={(el) => { editBtnRefs.current[u.id] = el; }} className="admin-btn admin-btn-edit" onClick={() => startEdit(u)} title="Editar" aria-label={`Editar a ${u.username}`}>
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                          <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/>
                        </svg>
                      </button>
                      <button className="admin-btn admin-btn-delete" onClick={() => setUserToDelete(u)} title="Eliminar" aria-label={`Eliminar a ${u.username}`}>
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                          <path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>
                        </svg>
                      </button>
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <AdminRecognitionUsage token={token} />

      <AdminReports token={token} />
      <AdminModeration token={token} />

      <ConfirmDialog
        open={!!userToDelete}
        title="¿Eliminar al usuario?"
        message={userToDelete && `Se borra la cuenta de ${userToDelete.username}. No se puede deshacer.`}
        confirmLabel="Eliminar"
        destructive
        busy={deleting}
        onConfirm={handleDelete}
        onCancel={() => setUserToDelete(null)}
        returnFocusRef={headingRef}
      />
      <ConfirmDialog
        open={!!roleChange}
        title={roleChange?.body.role === "admin" ? "¿Dar rol admin?" : "¿Quitar el rol admin?"}
        message={roleChange && (roleChange.body.role === "admin"
          ? `${roleChange.user.username} va a tener acceso al panel de admin.`
          : `${roleChange.user.username} deja de ser admin.`)}
        confirmLabel={roleChange?.body.role === "admin" ? "Dar rol admin y guardar" : "Quitar rol admin y guardar"}
        destructive={roleChange?.body.role !== "admin"}
        busy={saving}
        onConfirm={confirmRoleChange}
        onCancel={() => setRoleChange(null)}
        returnFocusRef={headingRef}
      />
    </div>
  );
}
