
const GAS_URL =
  'https://script.google.com/macros/s/AKfycbz3cGUC6hsUJfhKJJ-kCznEaYtwiBKcTPpBO-EK40ZB7q0cp4sHjhUye-zN4p1bcQ8s/exec';

const PRODUCT_REFRESH_MS = 5 * 60 * 1000;
const PRODUCT_KEEP_SECONDS = 7 * 24 * 60 * 60;
const SITE_ORIGIN = 'https://queena.tw';

// 依商品資料中的 W 分享網址定位；不使用列號或寫死商品名稱。
function queenaShareId_(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (!/^(?:www\.)?queena\.tw$/.test(u.hostname)) return '';
    const m = u.pathname.match(/^\/p\/([A-Za-z0-9_-]{1,80})\/?$/);
    return m ? m[1] : '';
  } catch (_) { return ''; }
}
function resolveQueenaSharedProduct_(data,id) {
  const list=data&&Array.isArray(data.products)?data.products:[];
  const matches=list.filter(function(p){
    if(p.identityReady===false)return false;
    return String(p.productId||'')===String(id)||(Array.isArray(p.shareIds)&&p.shareIds.indexOf(String(id))>=0)||(!p.productId&&queenaShareId_(p.shareUrl)===String(id));
  });
  return matches.length===1?matches[0]:null;
}
function injectQueenaShareTarget_(html,product) {
  const encoded=JSON.stringify({id:String(product.productId||queenaShareId_(product.shareUrl)||''),name:String(product.name||'')}).replace(/</g,'\\u003c').replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');
  const script='<script id="queenaStableShareTarget">window.__queenaResolvedShareTarget='+encoded+';</script>';
  return html.replace(/<head(?:\s[^>]*)?>/i,function(tag){return tag+script;});
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'cache-control': 'no-store',
      ...extraHeaders
    }
  });
}

function looksLikeJson(text) {
  const t = String(text || '').trim();
  return t.startsWith('{') || t.startsWith('[');
}

async function readGasJson(url, options) {
  let res = await fetch(url, {
    ...options,
    redirect: 'manual'
  });

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');

    if (location) {
      res = await fetch(location, {
        method: 'GET',
        redirect: 'follow',
        headers:
          options && options.headers
            ? options.headers
            : {}
      });
    }
  }

  const text = await res.text();

  if (!res.ok || !looksLikeJson(text)) {
    return {
      ok: false,
      message: 'Google 資料暫時讀取失敗',
      text
    };
  }

  try {
    JSON.parse(text);
  } catch (_) {
    return {
      ok: false,
      message: 'Google 回傳格式異常',
      text
    };
  }

  return {
    ok: true,
    text
  };
}

function productCacheKey(request) {
  const u = new URL(request.url);

  u.pathname = '/__queena_products_cache_v3__';
  u.search = '';

  return new Request(u.toString(), {
    method: 'GET'
  });
}

async function fetchFreshProducts() {
  const target = new URL(GAS_URL);

  target.searchParams.set('api', 'products');

  const result = await readGasJson(
    target.toString(),
    {
      method: 'GET',
      headers: {
        'accept': 'application/json,text/plain,*/*',
        'cache-control': 'no-cache'
      }
    }
  );

  if (!result.ok) {
    throw new Error(
      result.message || '商品資料讀取失敗'
    );
  }

  const parsed = JSON.parse(result.text);

  if (
    !parsed ||
    parsed.success === false ||
    !Array.isArray(parsed.products) ||
    !parsed.products.length
  ) {
    throw new Error('商品資料為空');
  }

  return new Response(result.text, {
    status: 200,
    headers: {
      'content-type':
        'application/json; charset=UTF-8',
      'cache-control':
        'public, max-age=' +
        PRODUCT_KEEP_SECONDS,
      'x-queena-cached-at':
        String(Date.now())
    }
  });
}

async function refreshProductCache(cache, key) {
  const fresh = await fetchFreshProducts();

  await cache.put(
    key,
    fresh.clone()
  );

  return fresh;
}

async function getProductsFast(request, ctx) {
  const cache = caches.default;
  const key = productCacheKey(request);
  const cached = await cache.match(key);

  if (cached) {
    const cachedAt =
      Number(
        cached.headers.get(
          'x-queena-cached-at'
        ) || 0
      );

    const age =
      cachedAt
        ? Date.now() - cachedAt
        : PRODUCT_REFRESH_MS + 1;

    if (age > PRODUCT_REFRESH_MS) {
      ctx.waitUntil(
        refreshProductCache(
          cache,
          key
        ).catch(() => {})
      );
    }

    return cached;
  }

  try {
    return await refreshProductCache(
      cache,
      key
    );
  } catch (err) {
    return jsonResponse(
      {
        success: false,
        message:
          err && err.message
            ? err.message
            : '商品資料暫時讀取不到'
      },
      502
    );
  }
}

async function getProductsObject(request, ctx) {
  const response =
    await getProductsFast(
      request,
      ctx
    );

  const text =
    await response.text();

  const data =
    JSON.parse(text);

  if (
    !data ||
    data.success === false ||
    !Array.isArray(data.products)
  ) {
    throw new Error('商品資料無效');
  }

  return data;
}

function escAttr(value) {
  return String(
    value == null ? '' : value
  )
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeSeed(data) {
  return JSON.stringify(data)
    .replace(/<\//g, '<\\/')
    .replace(/<!--/g, '<\\!--');
}

function replaceOrAddMeta(
  html,
  property,
  content
) {
  const escaped =
    escAttr(content);

  const re =
    new RegExp(
      '<meta\\s+property=["\\\']' +
      property.replace(':', '\\:') +
      '["\\\'][^>]*>',
      'i'
    );

  const tag =
    '<meta property="' +
    property +
    '" content="' +
    escaped +
    '">';

  return re.test(html)
    ? html.replace(re, tag)
    : html.replace(
        '</head>',
        '  ' + tag + '\n</head>'
      );
}

function replaceCanonical(
  html,
  url
) {
  const tag =
    '<link rel="canonical" href="' +
    escAttr(url) +
    '">';

  const re =
    /<link\s+rel=["']canonical["'][^>]*>/i;

  return re.test(html)
    ? html.replace(re, tag)
    : html.replace(
        '</head>',
        '  ' + tag + '\n</head>'
      );
}

function injectSeed(
  html,
  data
) {
  const seed =
    '<script type="application/json" id="queenaProductSeed">' +
    safeSeed(data) +
    '</script>\n';

  if (
    html.includes(
      'id="queenaProductSeed"'
    )
  ) {
    return html;
  }

  return html.replace(
    '</body>',
    seed + '</body>'
  );
}

async function serveShopPage(
  request,
  env,
  ctx,
  productRow
) {
  const assetUrl = new URL(request.url);

  assetUrl.pathname = '/';
  assetUrl.search = '';

  const assetReq =
    new Request(
      assetUrl.toString(),
      {
        method: 'GET'
      }
    );

  const asset =
    await env.ASSETS.fetch(assetReq);

  if (!asset.ok) {
    return asset;
  }

  let html =
    await asset.text();

  let productData = null;

  try {
    productData =
      await getProductsObject(
        request,
        ctx
      );
  } catch (_) {
    productData = null;
  }

  if (productRow) {
    let product = resolveQueenaSharedProduct_(productData, productRow);

    if (!product) {
      try {
        const cache =
          caches.default;

        const key =
          productCacheKey(request);

        const freshResponse =
          await refreshProductCache(
            cache,
            key
          );

        const freshText =
          await freshResponse
            .clone()
            .text();

        const freshData =
          JSON.parse(freshText);

        if (
          freshData &&
          freshData.success !== false &&
          Array.isArray(
            freshData.products
          )
        ) {
          productData = freshData;

          product = resolveQueenaSharedProduct_(freshData, productRow);
        }
      } catch (_) {}
    }

    if (!product) {
      return new Response(
        '商品暫時讀取不到，請稍後再試',
        {
          status: 503,
          headers: {
            'content-type':
              'text/plain; charset=UTF-8',
            'cache-control':
              'no-store, no-cache, must-revalidate, max-age=0'
          }
        }
      );
    }

    if (productData) {
      html =
        injectSeed(
          html,
          productData
        );
    }

    html = injectQueenaShareTarget_(html, product);

    const name =
      String(
        product.name ||
        'Queena SELECT'
      );

    const image =
      String(
        product.photo ||
        product.image ||
        ''
      ).trim() ||
      SITE_ORIGIN +
        '/queena-home.jpg';

    const canonical =
      SITE_ORIGIN +
      '/p/' +
      encodeURIComponent(
        String(productRow)
      );

    const desc =
      'Queena SELECT｜Queena 私心推薦 ♡';

    html =
      html.replace(
        /<title>[\s\S]*?<\/title>/i,
        '<title>' +
          escAttr(name) +
          '</title>'
      );

    html =
      replaceOrAddMeta(
        html,
        'og:title',
        name
      );

    html =
      replaceOrAddMeta(
        html,
        'og:description',
        desc
      );

    html =
      replaceOrAddMeta(
        html,
        'og:image',
        image
      );

    html =
      replaceOrAddMeta(
        html,
        'og:url',
        canonical
      );

    html =
      replaceOrAddMeta(
        html,
        'og:type',
        'website'
      );

    html =
      replaceCanonical(
        html,
        canonical
      );

  } else {

    if (productData) {
      html =
        injectSeed(
          html,
          productData
        );
    }

    html =
      replaceCanonical(
        html,
        SITE_ORIGIN + '/'
      );
  }

  return new Response(
    html,
    {
      status: 200,
      headers: {
        'content-type':
          'text/html; charset=UTF-8',
        'cache-control':
          'no-store, no-cache, must-revalidate, max-age=0',
        'pragma':
          'no-cache',
        'expires':
          '0'
      }
    }
  );
}

/* ==========================================
   LINE Login callback
========================================== */

async function handleLineAuthCallback(request) {

  const url =
    new URL(request.url);

  const code =
    String(
      url.searchParams.get('code') || ''
    ).trim();

  const state =
    String(
      url.searchParams.get('state') || ''
    ).trim();

  const lineError =
    String(
      url.searchParams.get(
        'error_description'
      ) ||
      url.searchParams.get(
        'error'
      ) ||
      ''
    ).trim();

  if (lineError) {
    return Response.redirect(
      SITE_ORIGIN +
      '/#line_error=' +
      encodeURIComponent(lineError),
      302
    );
  }

  if (!code || !state) {
    return Response.redirect(
      SITE_ORIGIN +
      '/#line_error=' +
      encodeURIComponent(
        'LINE 登入回傳資料不完整'
      ),
      302
    );
  }

  const target =
    new URL(GAS_URL);

  target.searchParams.set(
    'api',
    'lineCallback'
  );

  target.searchParams.set(
    'code',
    code
  );

  target.searchParams.set(
    'state',
    state
  );

  const result =
    await readGasJson(
      target.toString(),
      {
        method: 'GET',
        headers: {
          'accept':
            'application/json,text/plain,*/*',
          'cache-control':
            'no-cache'
        }
      }
    );

  if (!result.ok) {
    return Response.redirect(
      SITE_ORIGIN +
      '/#line_error=' +
      encodeURIComponent(
        result.message ||
        'LINE 身分確認失敗'
      ),
      302
    );
  }

  let data;

  try {
    data =
      JSON.parse(result.text);
  } catch (_) {
    return Response.redirect(
      SITE_ORIGIN +
      '/#line_error=' +
      encodeURIComponent(
        'LINE 身分確認格式異常'
      ),
      302
    );
  }

  if (
    !data ||
    data.success === false ||
    !data.rememberToken
  ) {
    return Response.redirect(
      SITE_ORIGIN +
      '/#line_error=' +
      encodeURIComponent(
        data && data.message
          ? data.message
          : 'LINE 身分確認失敗'
      ),
      302
    );
  }

  return Response.redirect(
    SITE_ORIGIN +
    '/#line_token=' +
    encodeURIComponent(
      String(data.rememberToken)
    ),
    302
  );
}

async function proxyGet(
  request,
  ctx
) {
  const url =
    new URL(request.url);

  const action =
    url.searchParams.get(
      'action'
    ) || '';

  if (action === 'products') {
    return getProductsFast(
      request,
      ctx
    );
  }

  const target =
    new URL(GAS_URL);

  target.searchParams.set(
    'api',
    action
  );

  for (
    const [key, value]
    of url.searchParams.entries()
  ) {
    if (
      key !== 'action' &&
      key !== '_cb'
    ) {
      target.searchParams.set(
        key,
        value
      );
    }
  }

  const result =
    await readGasJson(
      target.toString(),
      {
        method: 'GET',
        headers: {
          'accept':
            'application/json,text/plain,*/*',
          'cache-control':
            'no-cache'
        }
      }
    );

  if (!result.ok) {
    return jsonResponse(
      {
        success: false,
        message:
          result.message
      },
      502
    );
  }

  return new Response(
    result.text,
    {
      status: 200,
      headers: {
        'content-type':
          'application/json; charset=UTF-8',
        'cache-control':
          'no-store, no-cache, must-revalidate'
      }
    }
  );
}

async function proxyPost(request) {

  const incoming =
    await request.json();

  const action =
    incoming &&
    incoming.action
      ? String(
          incoming.action
        )
      : '';

  const payload =
    incoming &&
    incoming.payload
      ? incoming.payload
      : {};

  const body =
    new URLSearchParams();

  body.set(
    'type',
    action
  );

  if (action === 'checkout') {
    body.set('checkoutJson',JSON.stringify(payload));
  } else if (action === 'wishlist') {

    body.set('requestId', String(payload.requestId || ''));
    body.set(
      'rememberToken',
      String(
        payload.rememberToken ||
        ''
      )
    );

    body.set(
      'itemsJson',
      JSON.stringify(
        Array.isArray(
          payload.items
        )
          ? payload.items
          : []
      )
    );

  } else {

    Object.entries(
      payload || {}
    ).forEach(
      ([key, value]) => {

        body.set(
          key,
          typeof value === 'string'
            ? value
            : JSON.stringify(value)
        );
      }
    );
  }

  let res =
    await fetch(
      GAS_URL,
      {
        method: 'POST',
        headers: {
          'content-type':
            'application/x-www-form-urlencoded;charset=UTF-8',
          'accept':
            'application/json,text/plain,*/*'
        },
        body:
          body.toString(),
        redirect:
          'manual'
      }
    );

  if (
    res.status >= 300 &&
    res.status < 400
  ) {

    const location =
      res.headers.get(
        'location'
      );

    if (location) {

      res =
        await fetch(
          location,
          {
            method: 'GET',
            redirect: 'follow',
            headers: {
              'accept':
                'application/json,text/plain,*/*',
              'cache-control':
                'no-cache'
            }
          }
        );
    }
  }

  const text =
    await res.text();

  if (
    !res.ok ||
    !looksLikeJson(text)
  ) {

    return jsonResponse(
      {
        success: false,
        message:
          '訂單送出結果暫時異常，請先不要重複送出，稍後確認訂單紀錄'
      },
      502
    );
  }

  try {
    JSON.parse(text);
  } catch (_) {

    return jsonResponse(
      {
        success: false,
        message:
          '訂單送出結果格式異常，請先不要重複送出'
      },
      502
    );
  }

  return new Response(
    text,
    {
      status: 200,
      headers: {
        'content-type':
          'application/json; charset=UTF-8',
        'cache-control':
          'no-store, no-cache, must-revalidate'
      }
    }
  );
}

// ===== QUEENA monthly calendar (isolated storage and routes) =====
const QC_KEY = 'monthly-calendar-v1';
const QC_MAX_IMAGE = 4 * 1024 * 1024;

function qcError(message, status) {
  return jsonResponse(
    {success:false,message},
    status
  );
}

function qcSafeImage(value) {
  if (
    typeof value !== 'string' ||
    value.length > Math.ceil(QC_MAX_IMAGE/3)*4 + 64
  ) return null;

  const m =
    /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);

  if (!m || m[2].length % 4) return null;

  try {
    const raw = atob(m[2]);

    if (
      raw.length > QC_MAX_IMAGE ||
      raw.length < 12
    ) return null;

    const bytes =
      Uint8Array.from(raw,c=>c.charCodeAt(0));

    const png =
      bytes[0]===137 &&
      raw.slice(1,8)==='PNG\r\n\x1a\n';

    const jpeg =
      bytes[0]===255 &&
      bytes[1]===216 &&
      bytes[2]===255;

    const webp =
      raw.slice(0,4)==='RIFF' &&
      raw.slice(8,12)==='WEBP';

    if (!(
      m[1]==='png'&&png ||
      m[1]==='jpeg'&&jpeg ||
      m[1]==='webp'&&webp
    )) return null;

    return {
      type:'image/'+m[1],
      bytes
    };

  } catch (_) {
    return null;
  }
}

async function qcAuthorized(request, session) {

  if (
    typeof session !== 'string' ||
    !session ||
    session.length > 1024
  ) return false;

  // 沿用既有訂單管理者的伺服器端登入驗證。
  // 使用不會符合一般訂單資料的搜尋字串。

  const result = await proxyPost(
    new Request(request.url,{
      method:'POST',
      headers:{
        'content-type':'application/json'
      },
      body:JSON.stringify({
        action:'orderPortal',
        payload:{
          dataJson:JSON.stringify({
            op:'adminList',
            session,
            query:'__QUEENA_CALENDAR_AUTH_CHECK__'
          })
        }
      })
    })
  );

  if (!result.ok) return false;

  const data = await result.json();

  return !!data &&
    data.success!==false &&
    Array.isArray(data.orders) &&
    Number.isFinite(Number(data.matched));
}

async function qcReadBounded(request) {

  const max =
    Math.ceil(QC_MAX_IMAGE/3)*4+8192;

  const length =
    Number(request.headers.get('content-length'));

  if (
    length>max ||
    !request.body
  ) return null;

  const reader =
    request.body.getReader();

  const decoder =
    new TextDecoder();

  let total=0,text='';

  try {

    while(true) {

      const {done,value} =
        await reader.read();

      if(done) break;

      total += value.byteLength;

      if(total>max){
        await reader.cancel();
        return null;
      }

      text += decoder.decode(
        value,
        {stream:true}
      );
    }

    text += decoder.decode();

    return JSON.parse(text);

  } catch(_) {
    return null;
  }
}

async function qcHandle(request, env, pathname) {

  const store = env.QUEENA_CALENDAR;

  const pub =
    pathname==='/api/monthly-calendar';

  const image =
    pathname==='/api/monthly-calendar/image';

  if (pub || image) {

    if(request.method!=='GET')
      return qcError('Method not allowed',405);

    if(!store)
      return pub
        ?jsonResponse({
          success:true,
          visible:false
        })
        :qcError('尚未公開月曆',404);

    const record =
      await store.get(QC_KEY,'json');

    if(
      !record ||
      !record.visible ||
      !record.image
    )
      return pub
        ?jsonResponse({
          success:true,
          visible:false
        })
        :qcError('尚未公開月曆',404);

    if(pub)
      return jsonResponse({
        success:true,
        visible:true,
        month:record.month,
        revision:record.revision
      });

    const decoded =
      qcSafeImage(record.image);

    if(!decoded)
      return qcError('圖片格式錯誤',404);

    return new Response(
      decoded.bytes,
      {
        headers:{
          'content-type':decoded.type,
          'cache-control':'no-store',
          'x-content-type-options':'nosniff'
        }
      }
    );
  }

  if(request.method!=='POST')
    return qcError('Method not allowed',405);

  const origin =
    request.headers.get('origin');

  if(
    origin &&
    origin!==new URL(request.url).origin
  )
    return qcError('來源不符',403);

  if(!store)
    return qcError(
      '請先在 Cloudflare Pages 設定 QUEENA_CALENDAR KV 綁定',
      503
    );

  const data =
    await qcReadBounded(request);

  if(
    !data ||
    typeof data!=='object'
  )
    return qcError(
      '資料格式錯誤或圖片過大（上限 4 MB）',
      400
    );

  if(!await qcAuthorized(request,data.session))
    return qcError(
      '管理者登入已失效或無法驗證，請重新登入',
      401
    );

  if(data.op==='read') {

    const record =
      await store.get(QC_KEY,'json');

    return jsonResponse({
      success:true,
      calendar:record||null
    });
  }

  if(data.op!=='save')
    return qcError('無效操作',400);

  if(
    !/^20\d{2}-(0[1-9]|1[0-2])$/.test(data.month||'') ||
    typeof data.visible!=='boolean'
  )
    return qcError(
      '請選擇正確年月與顯示狀態',
      400
    );

  const prev =
    await store.get(QC_KEY,'json');

  const nextImage =
    data.image===undefined
      ?(prev&&prev.image||'')
      :data.image;

  if(nextImage && !qcSafeImage(nextImage))
    return qcError(
      '僅接受有效 JPG、PNG、WebP 圖片，且不超過 4 MB',
      400
    );

  if(data.visible&&!nextImage)
    return qcError(
      '請先上傳月曆圖片',
      400
    );

  const record = {
    month:data.month,
    visible:data.visible,
    image:nextImage||'',
    revision:crypto.randomUUID()
  };

  await store.put(
    QC_KEY,
    JSON.stringify(record)
  );

  return jsonResponse({
    success:true,
    calendar:{
      month:record.month,
      visible:record.visible,
      revision:record.revision
    }
  });
}

// ===== End QUEENA monthly calendar =====

// ===== QUEENA life proposal covers and product selections =====
// Separate KV keys; reuse the existing calendar binding and server-side admin session.
const QL_PREFIX = 'life-proposal-v1:';
function qlCanonicalUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > 1600) return '';
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
  } catch (_) { return ''; }
}
async function qlKey(value) {
  const url = qlCanonicalUrl(value);
  if (!url) return '';
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return Array.from(new Uint8Array(bytes), b=>b.toString(16).padStart(2,'0')).join('');
}
function qlPublic(record,key) {
  return record ? {productIds:record.productIds||[],coverUrl:record.image?'/api/life-proposal/image?key='+key+'&v='+encodeURIComponent(record.revision):'',revision:record.revision} : null;
}
async function qlHandle(request,env,pathname) {
  const store=env.QUEENA_CALENDAR;
  const url=new URL(request.url);
  if(pathname==='/api/life-proposal'||pathname==='/api/life-proposal/image'){
    if(request.method!=='GET')return qcError('Method not allowed',405);
    if(pathname==='/api/life-proposal'){
      const key=await qlKey(url.searchParams.get('url'));
      if(!key)return qcError('文章連結格式錯誤',400);
      if(!store)return jsonResponse({success:true,proposal:null});
      const record=await store.get(QL_PREFIX+key,'json');
      return jsonResponse({success:true,proposal:qlPublic(record,key)});
    }
    const key=url.searchParams.get('key')||'';
    if(!store||!/^[a-f0-9]{64}$/.test(key))return qcError('找不到封面',404);
    const record=await store.get(QL_PREFIX+key,'json'),decoded=record&&qcSafeImage(record.image);
    if(!decoded)return qcError('找不到封面',404);
    return new Response(decoded.bytes,{headers:{'content-type':decoded.type,'cache-control':'no-store','x-content-type-options':'nosniff'}});
  }
  if(request.method!=='POST')return qcError('Method not allowed',405);
  const origin=request.headers.get('origin');
  if(origin&&origin!==url.origin)return qcError('來源不符',403);
  if(!store)return qcError('找不到既有 QUEENA_CALENDAR KV 綁定',503);
  if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||''))return qcError('資料格式錯誤',400);
  const data=await qcReadBounded(request);
  if(!data||typeof data!=='object')return qcError('資料格式錯誤或圖片過大',400);
  if(!await qcAuthorized(request,data.session))return qcError('管理者登入已失效，請重新登入',401);
  const key=await qlKey(data.url);
  if(!key)return qcError('請選擇有效 HTTPS 文章連結',400);
  const prev=await store.get(QL_PREFIX+key,'json');
  if(data.op==='read')return jsonResponse({success:true,proposal:qlPublic(prev,key)});
  if(data.op!=='save')return qcError('無效操作',400);
  if((data.revision||'')!==(prev&&prev.revision||''))return qcError('設定已更新，請重新開啟文章後再儲存',409);
  if(!Array.isArray(data.productIds)||data.productIds.length>60||data.productIds.some(id=>typeof id!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(id)))return qcError('商品編號格式有誤，最多選擇 60 項商品',400);
  const nextImage=data.image===undefined?(prev&&prev.image||''):data.image;
  if(typeof nextImage!=='string'||(nextImage&&!qcSafeImage(nextImage)))return qcError('封面僅接受有效 JPG、PNG、WebP，且不超過 4 MB',400);
  const record={productIds:[...new Set(data.productIds)],image:nextImage,revision:crypto.randomUUID()};
  await store.put(QL_PREFIX+key,JSON.stringify(record));
  return jsonResponse({success:true,proposal:qlPublic(record,key)});
}
// ===== End QUEENA life proposal =====


export default {

  async fetch(
    request,
    env,
    ctx
  ) {

    try {

      const url =
        new URL(
          request.url
        );

      // 舊商品網址轉至品牌網域；API 與 OAuth 回傳仍留在原處處理。
      if ((request.method === 'GET' || request.method === 'HEAD') &&
          (url.hostname === 'queena-cart.pages.dev' || url.hostname === 'www.queena.tw') &&
          url.pathname !== '/api' && !url.pathname.startsWith('/api/') &&
          url.pathname !== '/auth/callback') {
        const destination = new URL(url.toString());
        destination.protocol = 'https:';
        destination.host = 'queena.tw';
        return new Response(null, {
          status: 302,
          headers: {location: destination.toString(), 'cache-control': 'no-store'}
        });
      }

      // 獨立的月曆 API，不更動原有 API 與 OAuth 路由。
      if ([
        '/api/monthly-calendar',
        '/api/monthly-calendar/image',
        '/api/monthly-calendar/admin'
      ].includes(url.pathname)) {

        return await qcHandle(
          request,
          env,
          url.pathname
        );
      }

      if (['/api/life-proposal','/api/life-proposal/image','/api/life-proposal/admin'].includes(url.pathname)) {
        return await qlHandle(request,env,url.pathname);
      }

      /* =========================
         LINE OAuth callback
      ========================= */

      if (
        request.method === 'GET' &&
        url.pathname === '/auth/callback'
      ) {
        return handleLineAuthCallback(
          request
        );
      }

      /* =========================
         API
      ========================= */

      if (
        url.pathname === '/api'
      ) {

        if (
          request.method === 'GET'
        ) {
          return proxyGet(
            request,
            ctx
          );
        }

        if (
          request.method === 'POST'
        ) {
          return proxyPost(
            request
          );
        }

        return jsonResponse(
          {
            success: false,
            message:
              'Method not allowed'
          },
          405
        );
      }

      /* =========================
         網頁
      ========================= */

      if (
        request.method === 'GET'
      ) {

        const m =
          url.pathname.match(
            /^\/p\/([A-Za-z0-9_-]{1,80})\/?$/
          );

        if (m) {

          return serveShopPage(
            request,
            env,
            ctx,
            m[1]
          );
        }

        if (
          url.pathname === '/'
        ) {

          return serveShopPage(
            request,
            env,
            ctx,
            null
          );
        }

        if (
          url.pathname ===
          '/index.html'
        ) {

          return env.ASSETS.fetch(
            request
          );
        }
      }

      return env.ASSETS.fetch(
        request
      );

    } catch (err) {

      return jsonResponse(
        {
          success: false,
          message:
            err &&
            err.message
              ? err.message
              : String(err)
        },
        500
      );
    }
  }
};
