import { useCallback, useEffect, useState } from 'react';
import { api, fieldErrors } from '../../api';
import { Loading, Pagination, StatusBadge } from '../../components/common';
import { date, money, shortId } from '../../format';
import { useStore } from '../../store';

// the last 30 days on top of the list, so the first thing an admin sees is how it's going
function Overview() {
  const [stats, setStats] = useState(null);
  useEffect(() => {
    api.get('/admin/stats?days=30').then(setStats).catch(() => setStats(null));
  }, []);
  if (!stats) return null;
  return (
    <section className="overview" aria-label="Last 30 days">
      <dl>
        <div><dt>Sold, last 30 days</dt><dd>{money(stats.revenueCents)}</dd></div>
        <div><dt>Paid orders</dt><dd>{stats.orders}</dd></div>
        <div><dt>Average order</dt><dd>{money(stats.averageCents)}</dd></div>
        <div><dt>Waiting to ship</dt><dd>{stats.waitingToShip}</dd></div>
      </dl>
      {stats.top.length > 0 && (
        <p className="muted small">
          Sold the most: {stats.top.map((t) => `${t.name} (${t.units})`).join(', ')}
        </p>
      )}
      {stats.runningOut?.length > 0 && (
        <p className="small">
          Running out at this pace:{' '}
          {stats.runningOut
            .map((p) => `${p.name} (${p.daysLeft === 0 ? 'out of stock' : `${p.stock} left, about ${p.daysLeft} ${p.daysLeft === 1 ? 'day' : 'days'}`})`)
            .join(', ')}
        </p>
      )}
    </section>
  );
}

// "Mark shipped" opens a field for the tracking code, which can stay empty; on a shipped order
// the same field adds the code or fixes it
function Shipping({ order, onSave }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const shipped = order.status === 'shipped';
  if (order.status !== 'paid' && !shipped) return null;

  if (!open) {
    return (
      <>
        {order.trackingCode && <div className="small tracking">{order.trackingCode}</div>}
        <button
          className={`small-button ${shipped ? 'secondary' : ''}`}
          onClick={() => { setCode(order.trackingCode ?? ''); setOpen(true); }}
        >
          {!shipped ? 'Mark shipped' : order.trackingCode ? 'Fix code' : 'Add tracking'}
        </button>
      </>
    );
  }

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    const saved = await onSave(order, code.trim());
    setBusy(false);
    if (saved) setOpen(false);
  }

  return (
    <form className="ship-form" onSubmit={submit}>
      <input
        autoFocus
        value={code}
        maxLength={60}
        required={shipped}
        onChange={(e) => setCode(e.target.value)}
        placeholder={shipped ? 'Tracking code' : 'Tracking code (optional)'}
        aria-label={`Tracking code for order #${shortId(order.id)}`}
      />
      <button className="small-button" disabled={busy}>{shipped ? 'Save' : 'Ship it'}</button>
      <button type="button" className="small-button secondary" onClick={() => setOpen(false)}>Cancel</button>
    </form>
  );
}

export default function AdminOrders() {
  const { notify } = useStore();
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');

  // waits for a pause in the typing; one letter would match nearly everyone, so it needs two
  useEffect(() => {
    const text = typed.trim().length >= 2 ? typed.trim() : '';
    if (text === search) return undefined;
    const timer = setTimeout(() => { setSearch(text); setPage(1); }, 300);
    return () => clearTimeout(timer);
  }, [typed, search]);

  // returns a cancel, so a slow answer to an older search doesn't replace the newer one
  const load = useCallback(() => {
    let current = true;
    const query = new URLSearchParams({ page });
    if (status) query.set('status', status);
    if (search) query.set('customer', search);
    api.get(`/admin/orders?${query}`)
      .then((d) => current && setData(d))
      .catch((e) => current && notify(e.message, 'error'));
    return () => { current = false; };
  }, [status, search, page, notify]);

  useEffect(() => load(), [load]);

  async function saveShipping(order, trackingCode) {
    try {
      if (order.status === 'shipped') {
        await api.put(`/admin/orders/${order.id}/tracking`, { trackingCode });
        notify('Tracking code saved. The customer sees it on the order page.');
      } else {
        await api.post(`/admin/orders/${order.id}/ship`, trackingCode ? { trackingCode } : {});
        notify(`Order #${shortId(order.id)} marked as shipped. The customer got an email.`);
      }
      load();
      return true;
    } catch (e) {
      notify(fieldErrors(e).trackingCode ?? e.message, 'error');
      return false;
    }
  }

  return (
    <>
      <Overview />
      <div className="filters">
        <input
          type="search"
          value={typed}
          maxLength={100}
          onChange={(e) => setTyped(e.target.value)}
          placeholder="Name, email or #order"
          aria-label="Search orders by customer or order number"
        />
        <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Status">
          <option value="">All orders</option>
          <option value="paid">Paid (to ship)</option>
          <option value="pending">Waiting for payment</option>
          <option value="shipped">Shipped</option>
          <option value="canceled">Canceled</option>
        </select>
      </div>

      {!data ? (
        <Loading />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Order</th><th>Customer</th><th>Items</th><th>Total</th><th>Status</th><th></th></tr>
            </thead>
            <tbody>
              {data.orders.map((o) => (
                <tr key={o.id}>
                  <td><strong>#{shortId(o.id)}</strong><br /><span className="muted small">{date(o.createdAt)}</span></td>
                  <td>{o.customer.name}<br /><span className="muted small">{o.customer.email}</span></td>
                  <td className="small">{o.items.map((i) => `${i.quantity}x ${i.name}`).join(', ')}</td>
                  <td>{money(o.totalCents)}</td>
                  <td><StatusBadge status={o.status} /></td>
                  <td><Shipping order={o} onSave={saveShipping} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.orders.length === 0 && <p className="muted center">{search ? `No orders found for "${search}".` : 'No orders here.'}</p>}
          <Pagination page={data.page} totalPages={data.totalPages} onChange={setPage} />
        </div>
      )}
    </>
  );
}
