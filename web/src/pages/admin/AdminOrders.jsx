import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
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

  async function ship(order) {
    try {
      await api.post(`/admin/orders/${order.id}/ship`);
      notify(`Order #${shortId(order.id)} marked as shipped. The customer got an email.`);
      load();
    } catch (e) {
      notify(e.message, 'error');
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
                  <td>{o.status === 'paid' && <button className="small-button" onClick={() => ship(o)}>Mark shipped</button>}</td>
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
