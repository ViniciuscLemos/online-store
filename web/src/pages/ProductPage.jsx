import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../api';
import { ProductCard, ProductImage, QuantityPicker, Skeleton } from '../components/common';
import { money, stockLabel } from '../format';
import { loadRecent, remember, saveRecent } from '../recent';
import { useStore } from '../store';
import NotFound from './NotFound';

export default function ProductPage() {
  const { slug } = useParams();
  const { user, cart, setQuantity, notify } = useStore();
  const navigate = useNavigate();
  const [product, setProduct] = useState(undefined);
  // whether this person asked for an email when it's back (only known when logged in)
  const [alert, setAlert] = useState(false);
  const [quantity, setQty] = useState(1);
  const [busy, setBusy] = useState(false);
  const [related, setRelated] = useState([]);
  const [together, setTogether] = useState([]);
  const [recent, setRecent] = useState([]);

  useEffect(() => {
    setProduct(undefined);
    api
      .get(`/products/${slug}`)
      .then((r) => {
        setProduct(r.product);
        setAlert(!!r.alert);
      })
      .catch(() => setProduct(null));
  }, [slug, user?.id]);

  // the ones looked at before this one, loaded fresh; then this one goes to the top of the list
  useEffect(() => {
    const before = loadRecent().filter((s) => s !== slug);
    saveRecent(remember(loadRecent(), slug));
    if (!before.length) return setRecent([]);
    let live = true;
    Promise.allSettled(before.map((s) => api.get(`/products/${s}`))).then((results) => {
      // one taken off the shop since is just left out
      if (live) setRecent(results.filter((r) => r.status === 'fulfilled').map((r) => r.value.product));
    });
    return () => { live = false; };
  }, [slug]);

  // what people who bought this one took along
  useEffect(() => {
    let live = true;
    setTogether([]);
    api
      .get(`/products/${slug}/bought-with`)
      .then((r) => live && setTogether(r.products))
      .catch(() => {});
    return () => { live = false; };
  }, [slug]);

  // a few more products from the same category, below the product
  const category = product?.category;
  useEffect(() => {
    if (!category) return;
    api
      .get(`/products?${new URLSearchParams({ category, limit: 5 })}`)
      .then((r) => setRelated(r.products.filter((p) => p.slug !== slug).slice(0, 4)))
      .catch(() => setRelated([]));
  }, [category, slug]);

  if (product === undefined) {
    return (
      <div className="product-page" aria-busy="true">
        <Skeleton height="auto" radius={6} style={{ aspectRatio: '1', display: 'block' }} />
        <div className="stack">
          <Skeleton width="20%" height={12} radius={3} />
          <Skeleton width="70%" height={44} radius={4} />
          <Skeleton width="25%" height={28} radius={4} />
          <Skeleton height={48} radius={6} />
          <Skeleton height={120} radius={6} />
        </div>
      </div>
    );
  }
  if (product === null) return <NotFound />;

  // one that is already in the row above doesn't need to show up twice
  const more = related.filter((p) => !together.some((t) => t.id === p.id));
  const inCart = cart.items.find((i) => i.product.id === product.id)?.quantity ?? 0;
  const canAdd = Math.max(0, product.stock - inCart);
  const stockClass = product.stock === 0 ? 'out' : product.stock <= 5 ? 'low' : '';

  async function add() {
    if (!user) return navigate(`/login?next=/products/${slug}`);
    setBusy(true);
    try {
      await setQuantity(product.id, inCart + quantity);
      notify(`${product.name} added to the cart.`);
      setQty(1);
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function toggleAlert() {
    if (!user) return navigate(`/login?next=/products/${slug}`);
    setBusy(true);
    try {
      const r = alert ? await api.delete(`/products/${slug}/alert`) : await api.put(`/products/${slug}/alert`);
      setAlert(r.alert);
      notify(r.alert ? `We'll email ${user.email} when it's back.` : "Okay, no email about this one.");
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <nav className="breadcrumb small" aria-label="Breadcrumb">
        <Link to="/">Shop</Link>
        <span aria-hidden="true">/</span>
        <Link to={`/?category=${encodeURIComponent(product.category)}`}>{product.category}</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{product.name}</span>
      </nav>
      <div className="product-page">
        <div className="product-gallery">
          <ProductImage product={product} size="large" />
        </div>
        <div className="product-details">
          <p className="label">{product.category}</p>
          <h1>{product.name}</h1>
          <p className="price big">{money(product.priceCents)}</p>
          <p className={`stock ${stockClass}`}>
            <span className="dot" aria-hidden="true" />
            {stockLabel(product.stock)}
            {stockClass === 'low' && ', order soon'}
          </p>

          {product.stock > 0 ? (
            <div className="buy">
              <QuantityPicker value={quantity} max={Math.max(1, canAdd)} onChange={setQty} disabled={canAdd === 0} />
              <button onClick={add} disabled={busy || canAdd === 0}>
                {canAdd === 0 ? 'All in your cart' : busy ? 'Adding...' : 'Add to cart'}
              </button>
            </div>
          ) : (
            <div className="buy sold-out">
              {alert ? (
                <>
                  <p className="small">You'll get an email when it's back.</p>
                  <button className="secondary" onClick={toggleAlert} disabled={busy}>Don't email me</button>
                </>
              ) : (
                <button onClick={toggleAlert} disabled={busy}>Email me when it's back</button>
              )}
            </div>
          )}
          {inCart > 0 && (
            <p className="muted small">
              You have {inCart} in your <Link to="/cart">cart</Link>.
            </p>
          )}

          <div className="info-list">
            <details open>
              <summary>Description</summary>
              <p>{product.description}</p>
            </details>
            <details>
              <summary>Paying and reserving</summary>
              <p>
                When you go to the checkout the items are put aside for you for 35 minutes. If the payment doesn't happen in
                that time, they go back to the shelf. The order only counts as paid when Stripe tells the server, not when
                the browser says so.
              </p>
            </details>
            <details>
              <summary>Emails</summary>
              <p>You get one email when the payment goes through and another one when the order ships.</p>
            </details>
          </div>
        </div>
      </div>

      {together.length > 0 && (
        <section className="related">
          <h2>Often bought with it</h2>
          <div className="grid">
            {together.map((p) => <ProductCard key={p.id} product={p} />)}
          </div>
        </section>
      )}

      {more.length > 0 && (
        <section className="related">
          <div className="row-between">
            <h2>More in {product.category}</h2>
            <Link to={`/?category=${encodeURIComponent(product.category)}`} className="see-all">See all</Link>
          </div>
          <div className="grid">
            {more.map((p) => <ProductCard key={p.id} product={p} />)}
          </div>
        </section>
      )}

      {recent.length > 0 && (
        <section className="related">
          <h2>You looked at</h2>
          <div className="grid">
            {recent.map((p) => <ProductCard key={p.id} product={p} />)}
          </div>
        </section>
      )}
    </>
  );
}
