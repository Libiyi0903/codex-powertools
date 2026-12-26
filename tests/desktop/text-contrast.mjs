import assert from 'node:assert/strict';

// Paint a background pixel and a full-coverage text pixel. Chrome resolves
// computed CSS colors (including color-mix), alpha and group opacity to sRGB.
export async function checkContrast(locator) {
  const readings = await locator.evaluateAll(nodes => {
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 1;
    const ctx = canvas.getContext('2d',{willReadFrequently:true});
    function luminance(rgb) {
      const [r,g,b] = Array.from(rgb,v => v/255)
        .map(c => c<=.04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
      return .2126*r + .7152*g + .0722*b;
    }
    return nodes.filter(el => el.checkVisibility({visibilityProperty:true,opacityProperty:true})).map(el => {
      const label = el.tagName + '.' + (el.getAttribute('class') ?? '');
      const style = getComputedStyle(el);
      ctx.clearRect(0,0,2,1);
      ctx.globalCompositeOperation = 'source-over';
      const svg = el instanceof SVGTextContentElement;
      ctx.fillStyle = svg ? style.fill : style.color;
      if (svg) ctx.globalAlpha = Number(style.fillOpacity);
      ctx.fillRect(1,0,1,1);
      ctx.globalAlpha = 1;
      for (let node = el; node; node = node.parentElement ?? node.getRootNode().host) {
        const layer = getComputedStyle(node);
        if (layer.backgroundImage!=='none' && ctx.getImageData(0,0,1,1).data[3]!==255)
          throw new Error('Use a separate check for image backgrounds behind '+label);
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = layer.backgroundColor;
        ctx.fillRect(0,0,2,1);
        if (layer.opacity!=='1') {
          ctx.globalCompositeOperation = 'destination-in';
          ctx.fillStyle = 'rgba(0,0,0,' + layer.opacity + ')';
          ctx.fillRect(0,0,2,1);
        }
      }
      const pixels = ctx.getImageData(0,0,2,1).data;
      if (pixels[3]!==255) throw new Error('No opaque background behind '+label);
      const bg = [...pixels.slice(0,3)], fg = [...pixels.slice(4,7)];
      const a = luminance(bg), b = luminance(fg);
      return {label,fg,bg,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
    });
  });
  assert.ok(readings.length,'No visible contrast targets in '+locator);
  assert.deepEqual(readings.filter(r => r.ratio<4.5),[],'Text below 4.5:1 in '+locator);
  return Math.min(...readings.map(r => r.ratio));
}

// Gradients, translucent grid lines and the selection slider are painted by
// Chromium. Hide just the glyphs, then sample their actual background pixels.
export async function checkDashboardStyle(page, panel) {
  const root = panel.locator('[data-pt-root]');
  const { name, titles, targets } = await root.evaluate(root => {
    const visible = selector => [...root.querySelectorAll(selector)].filter(el => el.checkVisibility());
    const titles = visible('.card h2,.pt-settings section>h2').map(el => {
      const css = getComputedStyle(el);
      return { family:css.fontFamily, weight:css.fontWeight, size:parseFloat(css.fontSize),
        hero:!!el.closest('.banner'), cycle:!!el.closest('.cycle'),
        radius:getComputedStyle(el.closest('.card') ?? el.nextElementSibling).borderRadius };
    });
    const targets = [];
    for (const el of visible('.pill button,.cycle .signal > span,.cycle .dial-time > span,.cycle .dial,'+
        '.banner :is(.stamp,.tag,.reset-label,.reset-note,.range,.plan-date,small,p,a),'+
        '.metric :is(.detail,.detail div,.detail span),.turn-summary,.turn-summary *')) {
      for (const node of el.childNodes) {
        if (node.nodeType!==Node.TEXT_NODE || !node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const {left,top,right,bottom} of range.getClientRects()) {
          if (top<0 || bottom>innerHeight) continue;
          targets.push({left,top,right,bottom,color:getComputedStyle(el).color,label:node.textContent});
        }
      }
    }
    return {name:root.dataset.page+' '+getComputedStyle(root).colorScheme,titles,targets};
  });
  assert.ok(titles.length>=3 && targets.length>=8,name);
  for (const {family,weight,size,hero,cycle,radius} of titles) {
    assert.match(family,/Segoe UI Variable.*Microsoft YaHei UI.*sans-serif/);
    assert.equal(weight,hero?'650':'600');
    assert.ok(cycle ? size===36 : hero ? size>=26 && size<=32 : size===16,name+' title '+size);
    assert.equal(radius,cycle?'20px':hero?'22px':'18px');
  }
  const png = await page.screenshot({animations:'disabled',scale:'css',
    style:'[data-pt-root] * {-webkit-text-fill-color:transparent !important}'});
  const ratios = await page.evaluate(async ({targets,bytes}) => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))],{type:'image/png'}));
    const ctx = new OffscreenCanvas(image.width,image.height).getContext('2d',{willReadFrequently:true});
    ctx.drawImage(image,0,0);
    function light(r,g,b) {
      const linear = v => v<=10 ? v/3294.6 : ((v/255+.055)/1.055)**2.4;
      return .2126*linear(r)+.7152*linear(g)+.0722*linear(b);
    }
    return targets.map(({left,top,right,bottom,color,label}) => {
      const data=ctx.getImageData(Math.ceil(left),Math.ceil(top),Math.floor(right)-Math.ceil(left),
        Math.floor(bottom)-Math.ceil(top)).data;
      const fg=light(...color.match(/\d+/g).map(Number));
      let ratio=Infinity;
      for(let i=0;i<data.length;i+=4){
        const bg=light(data[i],data[i+1],data[i+2]);
        ratio=Math.min(ratio,(Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05));
      }
      return {label,ratio};
    });
  },{targets,bytes:png.toString('base64')});
  assert.deepEqual(ratios.filter(r=>r.ratio<4.5),[],name+' painted contrast');
  const plain = await checkContrast(panel.locator('.heat-axis,.turn-counts,.model-table thead,.split-share,'+
    '.project-axis,.local-scope,.legend,.note,.record a,.window b,.history .sources a,.account .stamp,.health p'));
  console.log(name+' minimum contrast '+Math.min(plain,...ratios.map(r=>r.ratio)).toFixed(2));
}
