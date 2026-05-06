const {useState,useMemo,useRef,useCallback,useEffect}=React;

// ── XMLA Parser ───────────────────────────────────────────────────────────────
function parseXMLA(xmlText){
  // Detect JSON (Tabular Model format)
  const trimmed=xmlText.trim();
  if(trimmed.startsWith('{')||trimmed.startsWith('[')){
    return parseTabularJSON(xmlText);
  }
  const parser=new DOMParser();
  const doc=parser.parseFromString(xmlText,"text/xml");
  const root=doc.documentElement;
  const NS_XS="http://www.w3.org/2001/XMLSchema";
  const NS_MSDATA="urn:schemas-microsoft-com:xml-msdata";
  const NS_MSPROP="urn:schemas-microsoft-com:xml-msprop";

  // Tables
  const tables={};
  const allEls=root.getElementsByTagNameNS(NS_XS,"element");
  for(const elem of allEls){
    const tname=elem.getAttribute("name");
    if(!tname||!tname.startsWith("dbo_"))continue;
    const colEls=elem.getElementsByTagNameNS(NS_XS,"element");
    const cols=[];
    for(const col of colEls){
      const cn=col.getAttribute("name");
      if(!cn||cn.startsWith("dbo_"))continue;
      let t=col.getAttribute("type")||"";
      t=t.includes("}")?t.split("}")[1]:t.includes(":")?t.split(":")[1]:t;
      if(!t){const r=col.getElementsByTagNameNS(NS_XS,"restriction")[0];if(r)t=(r.getAttribute("base")||"").split(":").pop();}
      const ml=(col.getElementsByTagNameNS(NS_XS,"maxLength")[0]||{getAttribute:()=>""}).getAttribute("value")||"";
      const minOcc=col.getAttribute("minOccurs");
      const pk=(minOcc===null)||cn.toUpperCase().endsWith("_PK");
      const dbcol=col.getAttributeNS(NS_MSPROP,"DbColumnName")||col.getAttribute("DbColumnName")||cn;
      cols.push({c:cn,dbcol,t:t||"string",ml,pk});
    }
    tables[tname]=cols;
  }
  // xs:unique PKs
  for(const u of root.getElementsByTagNameNS(NS_XS,"unique")){
    const sel=u.getElementsByTagNameNS(NS_XS,"selector")[0];
    const fld=u.getElementsByTagNameNS(NS_XS,"field")[0];
    if(!sel||!fld)continue;
    const tbl=(sel.getAttribute("xpath")||"").replace(/^\.\//,"").replace(/^\//,"");
    const f=fld.getAttribute("xpath");
    if(tables[tbl]&&f)tables[tbl]=tables[tbl].map(c=>({...c,pk:c.c===f||c.dbcol===f?true:c.pk}));
  }
  // Relationships — handle both plain and msdata: namespace
  const rels=[];const seen=new Set();
  const walker=doc.createTreeWalker(root,1);
  let node=walker.nextNode();
  while(node){
    const local=node.localName||(node.tagName||"").split(":").pop();
    if(local==="Relationship"){
      const n=node.getAttribute("name")||"";
      const p=node.getAttributeNS(NS_MSDATA,"parent")||node.getAttribute("parent")||"";
      const pk=node.getAttributeNS(NS_MSDATA,"parentkey")||node.getAttribute("parentkey")||"";
      const c=node.getAttributeNS(NS_MSDATA,"child")||node.getAttribute("child")||"";
      const ck=node.getAttributeNS(NS_MSDATA,"childkey")||node.getAttribute("childkey")||"";
      const key=n+"|"+p+"|"+c+"|"+pk+"|"+ck;
      if(!seen.has(key)&&p&&c){seen.add(key);rels.push({n,p,pk,c,ck});}
    }
    node=walker.nextNode();
  }
  // If no dbo_ tables found, try Cube format
  if(!Object.keys(tables).length){
    return parseCubeXMLA(doc);
  }
  return{tables,rels};
}

// ── Cube XMLA Parser (Alter/Cube format) ─────────────────────────────────────
function parseCubeXMLA(doc){
  const root=doc.documentElement;
  function local(tag){return tag.includes('}')?tag.split('}')[1]:(tag.includes(':')?tag.split(':')[1]:tag);}
  function childTxt(el,tag){for(const c of el.children){if(local(c.tagName)===tag)return(c.textContent||'').trim();}return '';}
  function deepFind(el,tag){const w=document.createTreeWalker(el,1);let n=w.nextNode();while(n){if(local(n.tagName)===tag)return n;n=w.nextNode();}return null;}
  function deepFindAll(el,tag){const res=[];const w=document.createTreeWalker(el,1);let n=w.nextNode();while(n){if(local(n.tagName)===tag)res.push(n);n=w.nextNode();}return res;}

  const tables={};const rels=[];

  // Find Cube element
  let cube=null;
  const walker=doc.createTreeWalker(root,1);
  let n=walker.nextNode();
  while(n){if(local(n.tagName||n.localName||'')==='Cube'){cube=n;break;}n=walker.nextNode();}
  if(!cube)throw new Error("לא נמצא מבנה DSV או Cube תקין בקובץ זה.");

  // ── Step 1: Build map of DimensionID -> real TableID from Partitions & KeyColumns
  // TableID in KeyColumns tells us the real DB table name for each dimension
  const dimIdToTableId={};
  // Also collect real column names per table from ColumnIDs
  const tableColumns={};

  // From Partitions: MeasureGroup -> real TableID
  const mgIdToTableId={};
  for(const part of deepFindAll(cube,'Partition')){
    // Find parent MeasureGroup ID
    let mgEl=part.parentElement;
    while(mgEl&&local(mgEl.tagName)!=='MeasureGroup')mgEl=mgEl.parentElement;
    if(!mgEl)continue;
    const mgId=childTxt(mgEl,'ID');
    const srcEl=deepFind(part,'Source');
    if(srcEl){const tid=childTxt(srcEl,'TableID');if(tid&&mgId)mgIdToTableId[mgId]=tid;}
  }

  // From KeyColumns in Dimensions: AttributeID -> TableID + ColumnID
  for(const dimEl of deepFindAll(cube,'Dimension')){
    // Only top-level cube dimensions
    if(local(dimEl.parentElement?.tagName)!=='Dimensions')continue;
    const dimId=childTxt(dimEl,'ID');
    for(const attr of deepFindAll(dimEl,'Attribute')){
      for(const kc of deepFindAll(attr,'KeyColumn')){
        const tid=childTxt(kc,'TableID');
        const cid=childTxt(kc,'ColumnID');
        if(tid&&dimId&&!dimIdToTableId[dimId])dimIdToTableId[dimId]=tid;
        if(tid&&cid){
          if(!tableColumns[tid])tableColumns[tid]=new Set();
          tableColumns[tid].add(cid);
        }
      }
      // Also NameColumn
      const nc=deepFind(attr,'NameColumn');
      if(nc){const tid=childTxt(nc,'TableID');const cid=childTxt(nc,'ColumnID');
        if(tid&&cid){if(!tableColumns[tid])tableColumns[tid]=new Set();tableColumns[tid].add(cid);}}
    }
  }

  // ── Step 2: Build Dimension tables using real TableID names
  for(const dcontainer of cube.children){
    if(local(dcontainer.tagName)!=='Dimensions')continue;
    for(const dim of dcontainer.children){
      if(local(dim.tagName)!=='Dimension')continue;
      const dimId=childTxt(dim,'ID');
      const realTable=dimIdToTableId[dimId]||('dbo_'+dimId.replace(/ /g,'_'));
      const key='dbo_'+realTable.replace(/^dbo_/,'');
      const cols=[];
      // Attributes -> ColumnIDs as columns
      for(const attr of deepFindAll(dim,'Attribute')){
        const aname=childTxt(attr,'Name')||childTxt(attr,'AttributeID');
        // Get ColumnID for real DB column name
        let colId='';
        const kc=deepFind(attr,'KeyColumn');
        if(kc)colId=childTxt(kc,'ColumnID');
        const pk=deepFindAll(attr,'KeyColumn').length>0&&cols.length===0;
        if(aname)cols.push({c:colId||aname,dbcol:colId||aname,t:'string',ml:'',pk,displayName:aname});
      }
      tables[key]=cols;
    }
  }

  // ── Step 3: Build Fact tables using real TableID from Partitions
  for(const mgc of cube.children){
    if(local(mgc.tagName)!=='MeasureGroups')continue;
    for(const mg of mgc.children){
      if(local(mg.tagName)!=='MeasureGroup')continue;
      const mgId=childTxt(mg,'ID');
      const realTable=mgIdToTableId[mgId]||('dbo_DW_'+mgId.replace(/ /g,'_'));
      const key='dbo_'+realTable.replace(/^dbo_/,'');
      const cols=[];
      // Measures
      for(const mc of mg.children){
        if(local(mc.tagName)!=='Measures')continue;
        for(const m of mc.children){
          if(local(m.tagName)!=='Measure')continue;
          const mname=childTxt(m,'Name');
          const agg=childTxt(m,'AggregateFunction')||'Sum';
          // Get source ColumnID
          let colId='';
          const srcEl=deepFind(m,'Source');
          if(srcEl)colId=childTxt(srcEl,'ColumnID');
          if(mname)cols.push({c:colId||mname,dbcol:colId||mname,t:'measure:'+agg,ml:'',pk:false,displayName:mname});
        }
      }
      tables[key]=cols;
      // Relationships: Dim -> Fact
      const seenRels=new Set();
      for(const dc of mg.children){
        if(local(dc.tagName)!=='Dimensions')continue;
        for(const dim of dc.children){
          if(local(dim.tagName)!=='Dimension')continue;
          const did=childTxt(dim,'CubeDimensionID')||childTxt(dim,'DimensionID');
          if(!did)continue;
          const dimRealTable=dimIdToTableId[did]||('dbo_'+did.replace(/ /g,'_'));
          const dimKey='dbo_'+dimRealTable.replace(/^dbo_/,'');
          // Find join keys from Attributes
          for(const ac of dim.children){
            if(local(ac.tagName)!=='Attributes')continue;
            for(const attr of ac.children){
              if(local(attr.tagName)!=='Attribute')continue;
              const aid=childTxt(attr,'AttributeID');
              // Get real column names from KeyColumns
              let dimCol=aid,factCol=aid;
              const kcs=deepFindAll(attr,'KeyColumn');
              if(kcs[0])dimCol=childTxt(kcs[0],'ColumnID')||aid;
              if(kcs[1])factCol=childTxt(kcs[1],'ColumnID')||dimCol;
              else factCol=dimCol;
              const rkey=dimKey+'->'+key;
              if(aid&&!seenRels.has(rkey)){
                seenRels.add(rkey);
                rels.push({n:mgId+'-'+did,p:dimKey,pk:dimCol,c:key,ck:factCol});
              }
            }
          }
        }
      }
    }
  }

  if(!Object.keys(tables).length)throw new Error("לא נמצאו טבלאות בקובץ זה.");
  return{tables,rels};
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const isFact=t=>/^dbo_(DW_)?FACT_/i.test(t)||/^dbo_DW_FACT_/i.test(t)||/^Fact/i.test(t)||/_FACT_/i.test(t);
const sn=t=>t.replace(/^dbo_(DW_)?/i,'').replace(/^(Fact_|Dim_)/i,'');
const tC=t=>{
  const base=t?t.split(':')[0]:'';
  return ({int:{bg:"#dbeafe",c:"#1e40af"},int64:{bg:"#dbeafe",c:"#1e40af"},short:{bg:"#dbeafe",c:"#1e40af"},decimal:{bg:"#e0e7ff",c:"#3730a3"},double:{bg:"#e0e7ff",c:"#3730a3"},string:{bg:"#dcfce7",c:"#166534"},dateTime:{bg:"#fef3c7",c:"#92400e"},datetime:{bg:"#fef3c7",c:"#92400e"},boolean:{bg:"#f3e8ff",c:"#6d28d9"},measure:{bg:"#fef9c3",c:"#854d0e"}}[base]||{bg:"#f3f4f6",c:"#374151"});
};

function cardType(tables,rel){
  const pPK=tables[rel.p]?.some(c=>c.c===rel.pk&&c.pk);
  const cPK=tables[rel.c]?.some(c=>c.c===rel.ck&&c.pk);
  if(pPK&&cPK)return"1:1";if(pPK)return"1:N";if(cPK)return"N:1";return"N:M";
}

function buildEG(tables,rels){
  const m={};
  rels.forEach(r=>{const k=r.p+"||"+r.c;if(!m[k])m[k]={p:r.p,c:r.c,rels:[]};m[k].rels.push(r);});
  return Object.values(m).map(eg=>({...eg,cardinality:cardType(tables,eg.rels[0])}));
}

function buildLayout(tables,rels){
  const W=190,H=52,HGAP=300,VGAP=150;
  const tN=Object.keys(tables);
  const facts=tN.filter(isFact),dims=tN.filter(t=>!isFact(t));
  const pos={};
  if(!facts.length){
    tN.forEach((t,i)=>{pos[t]={x:100+(i%5)*(W+60),y:100+Math.floor(i/5)*(H+VGAP)};});
    return{pos,W,H};
  }
  const FACT_Y=Math.max(400,Math.ceil(dims.length/Math.max(facts.length,1)/3)*(H+VGAP)+220);
  facts.forEach((t,i)=>{pos[t]={x:200+i*HGAP,y:FACT_Y};});
  // Distribute dims: connected ones near their fact, rest spread evenly
  let rr=0;
  const d2f={};
  dims.forEach(d=>{
    let best=null,bs=0;
    facts.forEach(f=>{const s=rels.filter(r=>(r.p===d&&r.c===f)||(r.c===d&&r.p===f)).length;if(s>bs){bs=s;best=f;}});
    d2f[d]=best||(facts[rr++%facts.length]);
  });
  const byF={};facts.forEach(f=>{byF[f]=[];});
  dims.forEach(d=>{byF[d2f[d]].push(d);});
  // Grid layout: 3 cols above and below each fact
  facts.forEach((f,fi)=>{
    const fcx=200+fi*HGAP,ds=byF[f]||[];
    const cols=3,colW=W+45;
    const half=Math.ceil(ds.length/2);
    ds.forEach((d,di)=>{
      const isAbove=di<half;
      const li=isAbove?di:(di-half);
      const col=(li%cols)-Math.floor(cols/2);
      const row=Math.floor(li/cols);
      pos[d]={x:fcx+col*colW,y:isAbove?FACT_Y-(H+VGAP)*(row+1):FACT_Y+(H+VGAP)*(row+1)};
    });
  });
  let fi2=0;tN.filter(t=>!pos[t]).forEach(t=>{pos[t]={x:100+(fi2%4)*(W+60),y:50+Math.floor(fi2/4)*(H+60)};fi2++;});
  return{pos,W,H};
}

function edgePath(pos,from,to,W,H){
  const fx=pos[from]?.x??0,fy=pos[from]?.y??0,tx=pos[to]?.x??0,ty=pos[to]?.y??0;
  const fcx=fx+W/2,fcy=fy+H/2,tcx=tx+W/2,tcy=ty+H/2;
  function cl(cx,cy,ox,oy){const dx=ox-cx,dy=oy-cy;const sx=dx?Math.abs(W/2/dx):1e9,sy=dy?Math.abs(H/2/dy):1e9;const s=Math.min(sx,sy);return{x:cx+dx*s,y:cy+dy*s};}
  const a=cl(fcx,fcy,tcx,tcy),b=cl(tcx,tcy,fcx,fcy);
  return{x1:a.x,y1:a.y,x2:b.x,y2:b.y,mx:(a.x+b.x)/2,my:(a.y+b.y)/2};
}

// ── Tabular JSON Parser (Power BI / SSAS 1200+) ──────────────────────────────
function parseTabularJSON(jsonText){
  let data;
  try{ data=JSON.parse(jsonText); }catch(e){ throw new Error("קובץ JSON לא תקין: "+e.message); }

  // Navigate to model
  const model = data?.create?.database?.model
    || data?.model
    || data?.database?.model;
  if(!model) throw new Error("לא נמצא מבנה Tabular Model בקובץ JSON.");

  const tables={};
  const rels=[];

  // Tables + columns + measures
  for(const t of (model.tables||[])){
    const tname=t.name||'';
    if(!tname)continue;
    const cols=[];
    for(const c of (t.columns||[])){
      if(c.type==='calculated')continue; // skip calculated cols
      cols.push({
        c: c.name||'',
        dbcol: c.sourceColumn||c.name||'',
        t: c.dataType||'string',
        ml: '',
        pk: false,
        displayName: c.name||''
      });
    }
    // Measures as special columns
    for(const m of (t.measures||[])){
      cols.push({
        c: m.name||'',
        dbcol: m.name||'',
        t: 'measure',
        ml: m.formatString||'',
        pk: false,
        displayName: m.name||''
      });
    }
    tables[tname]=cols;
  }

  // Relationships
  const seen=new Set();
  for(const r of (model.relationships||[])){
    const from=r.fromTable||'', fromCol=r.fromColumn||'';
    const to=r.toTable||'',   toCol=r.toColumn||'';
    const key=from+'|'+fromCol+'|'+to+'|'+toCol;
    if(!seen.has(key)&&from&&to){
      seen.add(key);
      // In tabular: fromTable is the many-side (child/FK), toTable is one-side (parent/PK)
      rels.push({n:from+'-'+to, p:to, pk:toCol, c:from, ck:fromCol});
    }
  }

  if(!Object.keys(tables).length) throw new Error("לא נמצאו טבלאות בקובץ JSON.");
  return{tables,rels};
}

// ── Upload Screen ─────────────────────────────────────────────────────────────
function UploadScreen({onLoad}){
  const[drag,setDrag]=useState(false),[err,setErr]=useState(null),[loading,setLoading]=useState(false);
  const ref=useRef();
  const process=useCallback(file=>{
    if(!file)return;
    if(!file.name.match(/\.(xml|xmla)$/i)){setErr("יש להעלות קובץ XML או XMLA בלבד");return;}
    setLoading(true);setErr(null);
    const r=new FileReader();
    r.onload=e=>{try{onLoad({...parseXMLA(e.target.result),fileName:file.name});}catch(ex){setErr(ex.message);}setLoading(false);};
    r.onerror=()=>{setErr("שגיאה בקריאה");setLoading(false);};
    r.readAsText(file,"utf-8");
  },[onLoad]);

  return React.createElement("div",{style:{display:"flex",alignItems:"center",justifyContent:"center",height:"100vh",background:"#f8fafc",flexDirection:"column"}},
    React.createElement("div",{style:{width:500,display:"flex",flexDirection:"column",gap:20}},
      React.createElement("div",{style:{textAlign:"center"}},
        React.createElement("div",{style:{fontSize:30,fontWeight:800,color:"#1e2533",marginBottom:6}},"XMLA Schema Explorer"),
        React.createElement("div",{style:{fontSize:14,color:"#64748b"}},"העלה קובץ DSV/XMLA מ-SSAS Analysis Services")
      ),
      React.createElement("div",{
        onDragOver:e=>{e.preventDefault();setDrag(true);},
        onDragLeave:()=>setDrag(false),
        onDrop:e=>{e.preventDefault();setDrag(false);process(e.dataTransfer.files[0]);},
        onClick:()=>ref.current.click(),
        style:{border:"2px dashed "+(drag?"#7c3aed":"#cbd5e1"),borderRadius:16,padding:"50px 32px",textAlign:"center",cursor:"pointer",background:drag?"#f5f3ff":"#fff",transition:"all .2s"}
      },
        React.createElement("div",{style:{fontSize:52,marginBottom:12}},loading?"⏳":"📂"),
        React.createElement("div",{style:{fontSize:16,fontWeight:700,color:"#334155",marginBottom:6}},loading?"מנתח קובץ...":"גרור קובץ לכאן"),
        React.createElement("div",{style:{fontSize:13,color:"#94a3b8",marginBottom:16}},"קובץ .xml / .xmla מ-SSAS"),
        React.createElement("span",{style:{padding:"8px 22px",fontSize:13,fontWeight:600,borderRadius:8,border:"1px solid #7c3aed",color:"#7c3aed",background:"#f5f3ff"}},"בחר קובץ"),
        React.createElement("input",{ref,type:"file",accept:".xml,.xmla",style:{display:"none"},onChange:e=>process(e.target.files[0])})
      ),
      err&&React.createElement("div",{style:{background:"#fef2f2",border:"1px solid #fecaca",borderRadius:10,padding:"12px 16px",color:"#dc2626",fontSize:13,textAlign:"center"}},err),
      React.createElement("div",{style:{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:12}},
        [["🗂","טבלאות","Fact & Dim"],["🔗","קשרים","FK → PK"],["⚡","SQL","שאילתות AI"]].map(([icon,title,sub])=>
          React.createElement("div",{key:title,style:{background:"#fff",border:"1px solid #e2e8f0",borderRadius:10,padding:"14px",textAlign:"center"}},
            React.createElement("div",{style:{fontSize:24,marginBottom:4}},icon),
            React.createElement("div",{style:{fontSize:13,fontWeight:700,color:"#334155"}},title),
            React.createElement("div",{style:{fontSize:11,color:"#94a3b8"}},sub)
          )
        )
      )
    )
  );
}

// ── ERD View ──────────────────────────────────────────────────────────────────
function ERDView({tables,rels,edgeGroups,onTableClick}){
  const layout=useMemo(()=>buildLayout(tables,rels),[tables,rels]);
  const[zoom,setZoom]=useState(0.22),[pan,setPan]=useState({x:20,y:10});
  const[drag,setDrag]=useState(false),[dragStart,setDragStart]=useState(null);
  const[hl,setHl]=useState(null),[selEdge,setSelEdge]=useState(null);
  const ref=useRef();
  const{pos,W,H}=layout;
  const tN=Object.keys(tables);
  const allX=Object.values(pos).map(p=>p.x),allY=Object.values(pos).map(p=>p.y);
  const SVG_W=Math.max(900,Math.max(0,...allX)+W+300);
  const SVG_H=Math.max(600,Math.max(0,...allY)+H+300);
  const hlSet=useMemo(()=>{if(!hl)return new Set();const s=new Set([hl]);edgeGroups.forEach(eg=>{if(eg.p===hl||eg.c===hl){s.add(eg.p);s.add(eg.c);}});return s;},[hl,edgeGroups]);
  const cc={"1:1":"#0891b2","1:N":"#7c3aed","N:1":"#7c3aed","N:M":"#dc2626"};

  // Auto-fit on mount
  useEffect(()=>{
    if(!ref.current)return;
    const cw=ref.current.clientWidth||800,ch=ref.current.clientHeight||600;
    const zx=cw/SVG_W,zy=ch/SVG_H;
    const z=Math.min(zx,zy)*0.9;
    setZoom(Math.max(0.1,Math.min(1,z)));
    setPan({x:10,y:10});
  },[SVG_W,SVG_H]);

  return React.createElement("div",{style:{display:"flex",flexDirection:"column",height:"100%",background:"#f8fafc",position:"relative"}},
    React.createElement("div",{style:{display:"flex",alignItems:"center",gap:10,padding:"7px 14px",background:"#fff",borderBottom:"1px solid #e2e8f0",flexShrink:0,flexWrap:"wrap"}},
      React.createElement("span",{style:{fontSize:12,fontWeight:600,color:"#334155"}},"ERD — "+tN.length+" טבלאות, "+rels.length+" קשרים"),
      React.createElement("div",{style:{display:"flex",gap:3}},
        [["−",()=>setZoom(z=>Math.max(0.08,z-.06))],["+",()=>setZoom(z=>Math.min(3,z+.06))],["Fit",()=>{
          if(!ref.current)return;
          const cw=ref.current.clientWidth||800,ch=ref.current.clientHeight||600;
          const zx=cw/SVG_W,zy=ch/SVG_H;
          setZoom(Math.max(0.08,Math.min(1,Math.min(zx,zy)*0.9)));
          setPan({x:10,y:10});
        }]].map(([l,fn])=>
          React.createElement("button",{key:l,onClick:fn,style:{padding:"3px 10px",fontSize:12,border:"1px solid #e2e8f0",borderRadius:4,background:"#fff",cursor:"pointer",color:"#475569"}},l)
        )
      ),
      React.createElement("div",{style:{display:"flex",gap:12,marginRight:"auto",flexWrap:"wrap"}},
        [["#0891b2","1:1"],["#7c3aed","1:N"],["#dc2626","N:M"]].map(([col,lbl])=>
          React.createElement("span",{key:lbl,style:{display:"flex",alignItems:"center",gap:4,fontSize:11,color:"#64748b"}},
            React.createElement("span",{style:{display:"inline-block",width:20,height:3,background:col,borderRadius:2}}),lbl
          )
        )
      ),
      React.createElement("span",{style:{fontSize:10,color:"#cbd5e1"}},"גרור · גלגל · לחץ על קו")
    ),
    React.createElement("div",{ref,
      style:{flex:1,overflow:"hidden",cursor:drag?"grabbing":"grab"},
      onMouseDown:e=>{if(e.button!==0)return;setDrag(true);setDragStart({x:e.clientX-pan.x,y:e.clientY-pan.y});},
      onMouseMove:e=>{if(!drag)return;setPan({x:e.clientX-dragStart.x,y:e.clientY-dragStart.y});},
      onMouseUp:()=>setDrag(false),onMouseLeave:()=>setDrag(false),
      onWheel:e=>{e.preventDefault();setZoom(z=>Math.min(3,Math.max(0.08,z-e.deltaY*.001)));},
      onClick:e=>{if(e.target===ref.current||e.target.tagName==="svg")setSelEdge(null);}
    },
      React.createElement("svg",{width:SVG_W,height:SVG_H,
        style:{transform:"translate("+pan.x+"px,"+pan.y+"px) scale("+zoom+")",transformOrigin:"top left",display:"block",userSelect:"none"}
      },
        React.createElement("defs",null,
          React.createElement("marker",{id:"arr",markerWidth:"7",markerHeight:"5",refX:"7",refY:"2.5",orient:"auto"},React.createElement("polygon",{points:"0 0,7 2.5,0 5",fill:"#94a3b8"})),
          React.createElement("marker",{id:"arrhl",markerWidth:"7",markerHeight:"5",refX:"7",refY:"2.5",orient:"auto"},React.createElement("polygon",{points:"0 0,7 2.5,0 5",fill:"#7c3aed"}))
        ),
        // Edges
        ...edgeGroups.map((eg,i)=>{
          if(!pos[eg.p]||!pos[eg.c])return null;
          const{x1,y1,x2,y2,mx,my}=edgePath(pos,eg.p,eg.c,W,H);
          const isHl=hl&&(eg.p===hl||eg.c===hl);
          const isSel=selEdge&&selEdge.p===eg.p&&selEdge.c===eg.c;
          const col=isSel?"#f59e0b":isHl?cc[eg.cardinality]:"#d1d5db";
          return React.createElement("g",{key:i,style:{cursor:"pointer"},onClick:e=>{e.stopPropagation();setSelEdge(eg);}},
            React.createElement("line",{x1,y1,x2,y2,stroke:"transparent",strokeWidth:18}),
            React.createElement("line",{x1,y1,x2,y2,stroke:col,strokeWidth:isSel?3:isHl?2.5:1.5,
              strokeDasharray:eg.cardinality==="N:M"?"6,3":undefined,
              markerEnd:isHl||isSel?"url(#arrhl)":"url(#arr)",
              opacity:hl&&!isHl&&!isSel?0.08:1}),
            (isHl||isSel)
              ?React.createElement("g",null,
                React.createElement("rect",{x:mx-18,y:my-9,width:36,height:17,rx:4,fill:isSel?"#fef3c7":col,stroke:col,strokeWidth:1}),
                React.createElement("text",{x:mx,y:my+4,textAnchor:"middle",fontSize:10,fontWeight:"700",fill:isSel?"#92400e":"#fff"},eg.cardinality)
              )
              :React.createElement("text",{x:mx,y:my-4,textAnchor:"middle",fontSize:7,fill:"#bbb"},eg.cardinality)
          );
        }),
        // Nodes
        ...tN.map(t=>{
          const p=pos[t];if(!p)return null;
          const isF=isFact(t),isHl=hlSet.has(t),dimmed=hl&&!isHl;
          const hc=isF?"#7c3aed":"#0891b2";
          const rc=rels.filter(r=>r.p===t||r.c===t).length;
          const label=sn(t);
          return React.createElement("g",{key:t,style:{cursor:"pointer",opacity:dimmed?0.12:1,transition:"opacity .15s"},
            onClick:e=>{e.stopPropagation();onTableClick(t);},
            onMouseEnter:()=>setHl(t),onMouseLeave:()=>setHl(null)
          },
            React.createElement("rect",{x:p.x+3,y:p.y+3,width:W,height:H,rx:8,fill:"rgba(0,0,0,0.12)"}),
            React.createElement("rect",{x:p.x,y:p.y,width:W,height:H,rx:8,fill:hc,stroke:isHl?"#fff":"transparent",strokeWidth:isHl?2.5:0}),
            React.createElement("rect",{x:p.x+7,y:p.y+7,width:isF?30:24,height:13,rx:3,fill:"rgba(255,255,255,0.22)"}),
            React.createElement("text",{x:p.x+11,y:p.y+17,fontSize:8,fontWeight:"800",fill:"#fff"},isF?"FACT":"DIM"),
            React.createElement("text",{x:p.x+W/2,y:p.y+31,textAnchor:"middle",fontSize:10,fontWeight:"700",fill:"#fff"},label.length>24?label.slice(0,23)+"…":label),
            React.createElement("text",{x:p.x+W/2,y:p.y+H-5,textAnchor:"middle",fontSize:7,fill:"rgba(255,255,255,0.65)"},(tables[t]||[]).length+" עמ' · "+rc+" קש'")
          );
        })
      )
    ),
    // Edge popup
    selEdge&&React.createElement("div",{style:{position:"absolute",bottom:16,right:16,width:390,background:"#fff",borderRadius:12,boxShadow:"0 8px 30px rgba(0,0,0,0.18)",border:"1px solid #e2e8f0",overflow:"hidden",zIndex:10,animation:"fadeIn .15s"}},
      React.createElement("div",{style:{background:"#1e2533",padding:"11px 14px",display:"flex",alignItems:"center",gap:9}},
        React.createElement("div",{style:{flex:1}},
          React.createElement("div",{style:{fontSize:10,color:"#8b98b4",marginBottom:2}},"קשר נבחר"),
          React.createElement("div",{style:{fontSize:13,fontWeight:700,color:"#fff"}},sn(selEdge.p)+" → "+sn(selEdge.c))
        ),
        React.createElement("span",{style:{padding:"2px 9px",borderRadius:20,fontSize:11,fontWeight:700,background:cc[selEdge.cardinality]+"33",color:cc[selEdge.cardinality],border:"1px solid "+cc[selEdge.cardinality]+"55"}},selEdge.cardinality),
        React.createElement("button",{onClick:()=>setSelEdge(null),style:{background:"rgba(255,255,255,0.1)",border:"none",color:"#fff",fontSize:17,cursor:"pointer",width:24,height:24,borderRadius:5,padding:0}},"×")
      ),
      React.createElement("div",{style:{padding:"7px 14px",background:"#f8fafc",borderBottom:"1px solid #e2e8f0",fontSize:11,color:"#64748b"}},
        {"1:1":"יחיד ליחיד","1:N":"יחיד לרבים — Dim.PK → Fact.FK","N:M":"רבים לרבים"}[selEdge.cardinality]||selEdge.cardinality
      ),
      React.createElement("div",{style:{padding:"9px 14px",maxHeight:280,overflowY:"auto"}},
        React.createElement("div",{style:{fontSize:10,fontWeight:700,color:"#94a3b8",textTransform:"uppercase",marginBottom:7}},"שדות מחברים ("+selEdge.rels.length+")"),
        ...selEdge.rels.map((r,i)=>React.createElement("div",{key:i,style:{display:"grid",gridTemplateColumns:"1fr 22px 1fr",alignItems:"center",gap:7,padding:"7px 0",borderBottom:i<selEdge.rels.length-1?"1px solid #f1f5f9":"none"}},
          React.createElement("div",{style:{background:"#f0fdf4",border:"1px solid #bbf7d0",borderRadius:7,padding:"5px 9px"}},
            React.createElement("div",{style:{fontSize:9,color:"#16a34a",fontWeight:700,marginBottom:2}},"PK · "+sn(r.p)),
            React.createElement("div",{style:{fontFamily:"monospace",fontSize:11,color:"#14532d",fontWeight:600,wordBreak:"break-all"}},r.pk)
          ),
          React.createElement("div",{style:{textAlign:"center",color:"#94a3b8",fontSize:15}},"→"),
          React.createElement("div",{style:{background:"#eff6ff",border:"1px solid #bfdbfe",borderRadius:7,padding:"5px 9px"}},
            React.createElement("div",{style:{fontSize:9,color:"#1d4ed8",fontWeight:700,marginBottom:2}},"FK · "+sn(r.c)),
            React.createElement("div",{style:{fontFamily:"monospace",fontSize:11,color:"#1e3a8a",fontWeight:600,wordBreak:"break-all"}},r.ck)
          )
        ))
      )
    )
  );
}

// ── SQL View ──────────────────────────────────────────────────────────────────
function SQLView({tables,rels,apiSettings}){
  const[prompt,setPrompt]=useState(""),[loading,setLoading]=useState(false),[result,setResult]=useState(null),[err,setErr]=useState(null),[copied,setCopied]=useState(false),[history,setHistory]=useState([]);
  // Business context: user can describe tables/columns in Hebrew
  const[showCtx,setShowCtx]=useState(false);
  const[ctx,setCtx]=useState(""); // free text business context

  const sys=useMemo(()=>{
    var tStr=Object.entries(tables).map(function(e){
      var cols=e[1].map(function(c){return c.c+(c.pk?" [PK]":"")+(c.t==="measure"?" [MEASURE]":"");}).join(", ");
      return e[0]+": "+cols;
    }).join("\n");
    var rStr=rels.map(function(r){return r.p+"."+r.pk+" -> "+r.c+"."+r.ck;}).join("\n");
    var ctxBlock=ctx.trim()?"\n\nHEBREW BUSINESS CONTEXT (use this to understand column meanings):\n"+ctx.trim():"";
    return ["You are a SQL Server expert for a star-schema data warehouse.",
      "IMPORTANT: Use the Hebrew business context below to understand what the user is asking.",
      "When the user says a Hebrew business term, map it to the correct table/column using the context.",
      "Always prefer the most semantically correct table — check the business context carefully.",
      "",
      "TABLES:",tStr,"",
      "RELATIONSHIPS:",rStr,
      ctxBlock,
      "",
      'Return ONLY raw JSON (no markdown): {"sql":"...","explanation":"...Hebrew explanation of which tables/columns were used and why..."}'].join("\n");
  },[tables,rels,ctx]);

  const gen=async text=>{
    const q=text||prompt;if(!q.trim())return;
    setLoading(true);setResult(null);setErr(null);setCopied(false);
    try{
      // Determine provider and build request
      const isOR=(apiSettings?.provider==="openrouter");
      const apiKey=isOR?(apiSettings?.openrouterKey||""):(apiSettings?.anthropicKey||"");
      if(!apiKey)throw new Error("לא הוגדר API Key. לחץ על 'הגדר API' בכותרת.");
      const model=isOR?(apiSettings?.openrouterModel||"anthropic/claude-sonnet-4-5"):"claude-sonnet-4-20250514";
      let resp,raw;
      if(isOR){
        const payload={model,max_tokens:1500,messages:[{role:"system",content:sys},{role:"user",content:q}]};
        resp=await fetch("/api/chat/openrouter",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({apiKey,payload})});
        const data=await resp.json();
        raw=data.choices?.[0]?.message?.content||"";
      }else{
        const payload={model,max_tokens:1500,system:sys,messages:[{role:"user",content:q}]};
        resp=await fetch("/api/chat/anthropic",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({apiKey,payload})});
        const data=await resp.json();
        raw=data.content?.map(b=>b.text||"").join("")||"";
      }
      const parsed=JSON.parse(raw.replace(/```json|```/g,"").trim());
      setResult(parsed);setHistory(h=>[{prompt:q,...parsed},...h.slice(0,9)]);
    }catch(e){setErr("שגיאה: "+e.message);}
    setLoading(false);
  };

  const facts=Object.keys(tables).filter(isFact).map(sn).slice(0,2);
  const ex=facts.length>0?[...facts.map(f=>"כמה רשומות יש ב-"+f+"?"),...facts.map(f=>"הצג נתונים מ-"+f+" לפי תאריך")].slice(0,3):[];

  return React.createElement("div",{style:{display:"flex",height:"100%",overflow:"hidden"}},

    // ── Main area ──
    React.createElement("div",{style:{flex:1,display:"flex",flexDirection:"column",overflow:"hidden"}},

      // Input panel
      React.createElement("div",{style:{padding:"14px 18px",background:"#fff",borderBottom:"1px solid #e2e8f0",flexShrink:0}},
        React.createElement("div",{style:{fontSize:14,fontWeight:700,color:"#1e2533",marginBottom:3}},"תאר מה אתה רוצה לשאול"),
        React.createElement("div",{style:{fontSize:11,color:"#94a3b8",marginBottom:8}},"כתוב בעברית — הסוכן בונה SQL על פי הסכמה וההקשר העסקי"),

        // Business context toggle
        React.createElement("div",{style:{marginBottom:10}},
          React.createElement("button",{
            onClick:()=>setShowCtx(s=>!s),
            style:{fontSize:11,padding:"4px 12px",borderRadius:6,border:"1px solid "+(ctx.trim()?"#7c3aed":"#e2e8f0"),background:ctx.trim()?"#f5f3ff":"#f8fafc",color:ctx.trim()?"#7c3aed":"#64748b",cursor:"pointer",fontWeight:ctx.trim()?600:400,display:"flex",alignItems:"center",gap:5}
          },
            React.createElement("span",null,ctx.trim()?"✓":"📝"),
            ctx.trim()?"הקשר עסקי מוגדר — לחץ לעריכה":"הוסף הקשר עסקי (מה כל טבלה/עמודה מייצגת)"
          ),
          showCtx&&React.createElement("div",{style:{marginTop:8,padding:12,background:"#f5f3ff",borderRadius:8,border:"1px solid #ddd6fe"}},
            React.createElement("div",{style:{fontSize:11,color:"#6d28d9",fontWeight:600,marginBottom:6}},
              "📝 הסבר בעברית מה מייצגת כל טבלה/עמודה (הסוכן ישתמש בזה כדי להבין את השאלות שלך)"
            ),
            React.createElement("div",{style:{fontSize:10,color:"#8b5cf6",marginBottom:8}},
              'לדוגמה: "מערכת = DimMobileDevice.MobileDeviceDesc (מובייל/דסקטופ)", "התמחות = DimEmployee.OCCUPATION_FIELD"'
            ),
            React.createElement("textarea",{
              value:ctx,onChange:e=>setCtx(e.target.value),
              placeholder:'מערכת = DimMobileDevice.MobileDeviceDesc\nהתמחות = DimEmployee.OCCUPATION_FIELD\nרופא = DimEmployee.DocID\n...',
              style:{width:"100%",height:110,padding:"8px 10px",fontSize:12,border:"1px solid #c4b5fd",borderRadius:6,outline:"none",resize:"vertical",fontFamily:"inherit",direction:"rtl",background:"#fff",boxSizing:"border-box"}
            }),
            React.createElement("div",{style:{display:"flex",justifyContent:"flex-end",marginTop:6}},
              React.createElement("button",{onClick:()=>setShowCtx(false),style:{padding:"4px 12px",fontSize:11,borderRadius:5,border:"none",background:"#7c3aed",color:"#fff",cursor:"pointer"}},"שמור וסגור")
            )
          )
        ),

        React.createElement("textarea",{value:prompt,onChange:e=>setPrompt(e.target.value),
          onKeyDown:e=>{if(e.key==="Enter"&&(e.ctrlKey||e.metaKey)){e.preventDefault();gen();}},
          placeholder:"לדוגמה: כל הרופאים של שנת 2025 לפי התמחות ומערכת",
          style:{width:"100%",minHeight:70,padding:"10px 12px",fontSize:13,border:"1.5px solid #e2e8f0",borderRadius:9,outline:"none",resize:"vertical",fontFamily:"inherit",lineHeight:1.6,boxSizing:"border-box",direction:"rtl",background:"#f8fafc"}}),

        React.createElement("div",{style:{display:"flex",alignItems:"center",gap:9,marginTop:9}},
          React.createElement("button",{onClick:()=>gen(),disabled:loading||!prompt.trim(),
            style:{padding:"8px 20px",fontSize:12,fontWeight:700,borderRadius:7,border:"none",background:loading||!prompt.trim()?"#e2e8f0":"#7c3aed",color:loading||!prompt.trim()?"#94a3b8":"#fff",cursor:loading||!prompt.trim()?"default":"pointer",display:"flex",alignItems:"center",gap:7}},
            loading?[React.createElement("span",{key:"s",style:{display:"inline-block",width:13,height:13,border:"2px solid #fff",borderTopColor:"transparent",borderRadius:"50%",animation:"spin .7s linear infinite"}}),"מייצר..."]:"⚡ צור שאילתה"
          ),
          React.createElement("span",{style:{fontSize:10,color:"#cbd5e1"}},"Ctrl+Enter")
        )
      ),

      // Quick examples
      ex.length>0&&React.createElement("div",{style:{padding:"7px 18px",background:"#f8fafc",borderBottom:"1px solid #e2e8f0",flexShrink:0,display:"flex",flexWrap:"wrap",gap:5}},
        ex.map(e=>React.createElement("button",{key:e,onClick:()=>{setPrompt(e);gen(e);},style:{padding:"4px 10px",fontSize:11,border:"1px solid #e2e8f0",borderRadius:18,background:"#fff",cursor:"pointer",color:"#475569"}},e))
      ),

      // Result
      React.createElement("div",{style:{flex:1,overflow:"auto",padding:"14px 18px"}},
        err&&React.createElement("div",{style:{background:"#fef2f2",border:"1px solid #fecaca",borderRadius:9,padding:"12px",color:"#dc2626",fontSize:13}},err),
        loading&&React.createElement("div",{style:{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:14,height:"180px",color:"#94a3b8"}},
          React.createElement("div",{style:{width:32,height:32,border:"3px solid #e2e8f0",borderTopColor:"#7c3aed",borderRadius:"50%",animation:"spin .8s linear infinite"}}),
          React.createElement("div",{style:{fontSize:12}},"מנתח את הסכמה וההקשר...")
        ),
        result&&!loading&&React.createElement("div",{style:{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .2s"}},
          React.createElement("div",{style:{background:"#f0f7ff",border:"1px solid #bfdbfe",borderRadius:9,padding:"12px 16px"}},
            React.createElement("div",{style:{fontSize:10,fontWeight:700,color:"#1d4ed8",marginBottom:5,textTransform:"uppercase"}},"הסבר — אילו טבלות ועמודות נבחרו ולמה"),
            React.createElement("div",{style:{fontSize:12,color:"#1e3a8a",lineHeight:1.7}},result.explanation)
          ),
          React.createElement("div",{style:{background:"#0f172a",borderRadius:10,overflow:"hidden"}},
            React.createElement("div",{style:{display:"flex",alignItems:"center",padding:"9px 14px",background:"#1e293b"}},
              React.createElement("span",{style:{fontSize:10,fontWeight:700,color:"#94a3b8",textTransform:"uppercase"}},"SQL"),
              React.createElement("button",{onClick:()=>{navigator.clipboard.writeText(result.sql);setCopied(true);setTimeout(()=>setCopied(false),2000);},
                style:{marginRight:"auto",padding:"3px 10px",fontSize:10,borderRadius:5,border:"1px solid #334155",background:copied?"#166534":"#334155",color:copied?"#bbf7d0":"#94a3b8",cursor:"pointer"}},copied?"✓ הועתק":"העתק")
            ),
            React.createElement("pre",{style:{margin:0,padding:"14px 18px",fontSize:11,lineHeight:1.8,color:"#e2e8f0",overflowX:"auto",fontFamily:"monospace",direction:"ltr",textAlign:"left"}},result.sql)
          )
        ),
        !result&&!loading&&!err&&React.createElement("div",{style:{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",height:"180px",gap:9,color:"#94a3b8"}},
          React.createElement("span",{style:{fontSize:32}},"⚡"),
          React.createElement("span",{style:{fontSize:13}},"כתוב מה אתה רוצה לדעת")
        )
      )
    ),

    // ── History panel ──
    React.createElement("div",{style:{width:230,background:"#fff",borderRight:"1px solid #e2e8f0",display:"flex",flexDirection:"column",overflow:"hidden",flexShrink:0}},
      React.createElement("div",{style:{padding:"10px 12px",borderBottom:"1px solid #e2e8f0",fontSize:10,fontWeight:700,color:"#94a3b8",textTransform:"uppercase"}},"היסטוריה"),
      React.createElement("div",{style:{flex:1,overflowY:"auto"}},
        history.length===0&&React.createElement("div",{style:{padding:"18px 12px",fontSize:11,color:"#cbd5e1",textAlign:"center"}},"עדיין אין שאילתות"),
        ...history.map((h,i)=>React.createElement("div",{key:i,
          onClick:()=>{setPrompt(h.prompt);setResult({sql:h.sql,explanation:h.explanation});setCopied(false);},
          style:{padding:"9px 12px",borderBottom:"1px solid #f1f5f9",cursor:"pointer"},
          onMouseEnter:e=>e.currentTarget.style.background="#f8fafc",
          onMouseLeave:e=>e.currentTarget.style.background=""},
          React.createElement("div",{style:{fontSize:11,color:"#334155",fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",marginBottom:2}},h.prompt),
          React.createElement("div",{style:{fontSize:9,color:"#94a3b8",fontFamily:"monospace",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}},h.sql?.split("\n")[0])
        ))
      )
    )
  );
}

// ── Table helpers ─────────────────────────────────────────────────────────────
function TypePill({name}){
  const isF=isFact(name);
  return React.createElement("span",{style:{fontSize:9,fontWeight:700,padding:"2px 5px",borderRadius:3,background:isF?"#fee2e2":"#d1fae5",color:isF?"#991b1b":"#065f46"}},isF?"FACT":"DIM");
}
function TBox({tn,cn,kt,cur,nav,tables}){
  return React.createElement("div",{onClick:()=>!cur&&nav(tn),style:{flex:1,background:cur?"#f0f7ff":"#fff",border:cur?"2px solid #3b82f6":"1px solid #e2e8f0",borderRadius:9,padding:"10px 12px",cursor:cur?"default":"pointer"}},
    React.createElement("div",{style:{fontSize:9,color:"#94a3b8",fontWeight:600,marginBottom:5,textTransform:"uppercase"}},kt==="PK"?"מקור":"יעד"),
    React.createElement("div",{style:{display:"flex",alignItems:"center",gap:5,marginBottom:7}},
      React.createElement(TypePill,{name:tn}),
      React.createElement("span",{style:{fontSize:11,fontWeight:700,color:cur?"#1e2533":"#2563eb",textDecoration:cur?undefined:"underline"}},sn(tn)),
      cur&&React.createElement("span",{style:{fontSize:9,color:"#3b82f6",fontWeight:600,marginRight:"auto",background:"#eff6ff",padding:"1px 5px",borderRadius:3}},"נוכחית")
    ),
    React.createElement("div",{style:{display:"inline-flex",alignItems:"center",gap:5,background:"#f8fafc",border:"1px solid #e2e8f0",borderRadius:5,padding:"3px 8px"}},
      React.createElement("span",{style:{fontSize:9,fontWeight:700,padding:"1px 4px",borderRadius:2,background:kt==="PK"?"#dcfce7":"#dbeafe",color:kt==="PK"?"#166534":"#1e40af"}},kt),
      React.createElement("span",{style:{fontFamily:"monospace",fontSize:10,color:"#1e2533",fontWeight:600,wordBreak:"break-all"}},cn)
    )
  );
}
function RelCard({rel,tables,selected,onNav}){
  const crd=cardType(tables,rel);
  const cc2={"1:1":"#0891b2","1:N":"#7c3aed","N:1":"#7c3aed","N:M":"#dc2626"};
  return React.createElement("div",{style:{background:"#fff",border:"1px solid #e5e7eb",borderRadius:10,overflow:"hidden",boxShadow:"0 1px 3px rgba(0,0,0,0.05)"}},
    React.createElement("div",{style:{display:"grid",gridTemplateColumns:"1fr 44px 1fr",alignItems:"center",padding:"12px 12px 9px"}},
      React.createElement(TBox,{tn:rel.p,cn:rel.pk,kt:"PK",cur:rel.p===selected,nav:onNav,tables}),
      React.createElement("div",{style:{display:"flex",flexDirection:"column",alignItems:"center",gap:3}},
        React.createElement("div",{style:{width:"100%",height:2,background:"#e2e8f0",position:"relative"}},
          React.createElement("div",{style:{position:"absolute",right:0,top:"50%",transform:"translateY(-50%)",width:0,height:0,borderTop:"5px solid transparent",borderBottom:"5px solid transparent",borderRight:"8px solid #94a3b8"}})
        ),
        React.createElement("span",{style:{fontSize:9,fontWeight:700,padding:"1px 5px",borderRadius:3,background:cc2[crd]+"22",color:cc2[crd],border:"1px solid "+cc2[crd]+"44",marginTop:2}},crd)
      ),
      React.createElement(TBox,{tn:rel.c,cn:rel.ck,kt:"FK",cur:rel.c===selected,nav:onNav,tables})
    ),
    React.createElement("div",{style:{padding:"4px 12px 7px",borderTop:"1px solid #f1f5f9",fontSize:9,color:"#94a3b8",fontFamily:"monospace",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}},rel.n)
  );
}

// ── Main App ──────────────────────────────────────────────────────────────────
function App(){
  const[schema,setSchema]=useState(null),[selected,setSelected]=useState(null);
  const[view,setView]=useState("table"),[tab,setTab]=useState("cols");
  const[search,setSearch]=useState(""),[colSearch,setColSearch]=useState("");
  // API settings - persisted in localStorage
  const[apiSettings,setApiSettings]=useState(()=>{
    try{const s=localStorage.getItem('xmla_api_settings');return s?JSON.parse(s):{provider:'anthropic',anthropicKey:'',openrouterKey:'',openrouterModel:'anthropic/claude-sonnet-4-5'};}catch{return{provider:'anthropic',anthropicKey:'',openrouterKey:'',openrouterModel:'anthropic/claude-sonnet-4-5'};}
  });
  const[showApiSettings,setShowApiSettings]=useState(false);
  const saveApiSettings=s=>{setApiSettings(s);try{localStorage.setItem('xmla_api_settings',JSON.stringify(s));}catch{}};

  const EG=useMemo(()=>schema?buildEG(schema.tables,schema.rels):[],[schema]);
  const tNames=useMemo(()=>schema?Object.keys(schema.tables).filter(t=>t.toLowerCase().includes(search.toLowerCase())):[],[schema,search]);
  const cols=schema&&selected?(schema.tables[selected]||[]):[];
  const rels=schema&&selected?schema.rels.filter(r=>r.p===selected||r.c===selected):[];
  const fCols=useMemo(()=>cols.filter(c=>c.c.toLowerCase().includes(colSearch.toLowerCase())),[cols,colSearch]);

  const pick=t=>{setSelected(t);setView("table");setTab("cols");setColSearch("");};
  const navR=t=>{setSelected(t);setView("table");setTab("rels");};
  const loadSchema=useCallback(data=>{setSchema(data);setSelected(null);setView("table");setSearch("");},[]);

  if(!schema)return React.createElement("div",{style:{position:"relative",height:"100vh"}},
    React.createElement(UploadScreen,{onLoad:loadSchema}),
    React.createElement("button",{
      onClick:()=>setShowApiSettings(true),
      style:{position:"absolute",top:14,left:14,padding:"6px 14px",fontSize:12,fontWeight:600,borderRadius:7,border:"1px solid "+(apiSettings.anthropicKey||apiSettings.openrouterKey?"#3fb950":"#f85149"),background:"#1e2533",color:apiSettings.anthropicKey||apiSettings.openrouterKey?"#3fb950":"#f85149",cursor:"pointer",display:"flex",alignItems:"center",gap:5}
    },
      React.createElement("span",null,apiSettings.anthropicKey||apiSettings.openrouterKey?"🔑":"⚠️"),
      apiSettings.anthropicKey||apiSettings.openrouterKey?"API מוגדר":"הגדר API Key"
    )
  );

  const fCount=Object.keys(schema.tables).filter(isFact).length;
  const dCount=Object.keys(schema.tables).length-fCount;

  return React.createElement("div",{style:{fontFamily:"system-ui,sans-serif",direction:"rtl",display:"flex",flexDirection:"column",height:"100vh",background:"#f1f5f9"}},
    // Header
    React.createElement("div",{style:{background:"#1e2533",color:"#fff",padding:"9px 18px",display:"flex",alignItems:"center",gap:10,flexShrink:0,flexWrap:"wrap"}},
      React.createElement("span",{style:{fontWeight:700,fontSize:14}},"XMLA Schema Explorer"),
      React.createElement("span",{style:{color:"#8b98b4",fontSize:11,maxWidth:200,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}},schema.fileName),
      React.createElement("div",{style:{display:"flex",background:"#2d3548",borderRadius:7,padding:2,gap:2}},
        [["table","📋","טבלאות"],["erd","🗺","ERD"],["sql","⚡","SQL"]].map(([v,icon,l])=>
          React.createElement("button",{key:v,onClick:()=>setView(v),style:{padding:"4px 12px",fontSize:11,fontWeight:600,borderRadius:5,border:"none",cursor:"pointer",background:view===v?"#4f5e80":"transparent",color:view===v?"#fff":"#8b98b4",display:"flex",alignItems:"center",gap:4}},icon," ",l)
        )
      ),
      React.createElement("div",{style:{marginRight:"auto",display:"flex",gap:7,flexWrap:"wrap"}},
        [[Object.keys(schema.tables).length,"טבלאות"],[schema.rels.length,"קשרים"],[fCount,"Fact"],[dCount,"Dim"]].map(([n,l])=>
          React.createElement("span",{key:l,style:{background:"#2d3548",borderRadius:10,padding:"2px 9px",fontSize:11,color:"#a8b4cc"}},React.createElement("b",{style:{color:"#7eb8f7"}},n)," ",l)
        )
      ),
      React.createElement("button",{onClick:()=>setShowApiSettings(true),style:{padding:"4px 11px",fontSize:10,fontWeight:600,borderRadius:5,border:"1px solid "+(apiSettings.anthropicKey||apiSettings.openrouterKey?"#3fb950":"#f85149"),background:"transparent",color:apiSettings.anthropicKey||apiSettings.openrouterKey?"#3fb950":"#f85149",cursor:"pointer",display:"flex",alignItems:"center",gap:4}},
  React.createElement("span",null,apiSettings.anthropicKey||apiSettings.openrouterKey?"🔑":"⚠️"),
  apiSettings.anthropicKey||apiSettings.openrouterKey?"API מוגדר":"הגדר API"
),
React.createElement("button",{onClick:()=>setSchema(null),style:{padding:"4px 11px",fontSize:10,fontWeight:600,borderRadius:5,border:"1px solid #4f5e80",background:"transparent",color:"#8b98b4",cursor:"pointer"}},"📂 קובץ חדש")
    ),
    // Views
    view==="erd"&&React.createElement("div",{style:{flex:1,overflow:"hidden"}},React.createElement(ERDView,{tables:schema.tables,rels:schema.rels,edgeGroups:EG,onTableClick:pick})),
    view==="sql"&&React.createElement("div",{style:{flex:1,overflow:"hidden"}},React.createElement(SQLView,{tables:schema.tables,rels:schema.rels,apiSettings})),
    view==="table"&&React.createElement("div",{style:{display:"flex",flex:1,overflow:"hidden"}},
      // Sidebar
      React.createElement("div",{style:{width:235,background:"#fff",borderLeft:"1px solid #e2e6ea",display:"flex",flexDirection:"column",overflow:"hidden",flexShrink:0}},
        React.createElement("div",{style:{padding:"9px 11px",borderBottom:"1px solid #e2e6ea"}},
          React.createElement("input",{value:search,onChange:e=>setSearch(e.target.value),placeholder:"חפש טבלה...",style:{width:"100%",padding:"5px 9px",fontSize:12,border:"1px solid #d0d5dd",borderRadius:5,outline:"none"}})
        ),
        React.createElement("div",{style:{overflowY:"auto",flex:1}},
          ...[true,false].map(isF=>{
            const group=tNames.filter(t=>isFact(t)===isF);
            if(!group.length)return null;
            return React.createElement("div",{key:String(isF)},
              React.createElement("div",{style:{padding:"5px 11px 3px",fontSize:9,fontWeight:700,color:"#8b98b4",textTransform:"uppercase",letterSpacing:1,background:"#f8f9fa",borderBottom:"1px solid #e2e6ea"}},isF?"Fact":"Dimension"),
              ...group.map(t=>{
                const act=selected===t,rc=schema.rels.filter(r=>r.p===t||r.c===t).length;
                return React.createElement("div",{key:t,onClick:()=>pick(t),style:{display:"flex",alignItems:"center",gap:6,padding:"6px 11px",cursor:"pointer",borderBottom:"1px solid #f0f2f5",fontSize:11,background:act?"#eef4ff":"transparent",borderRight:act?"3px solid #3b82f6":"3px solid transparent"}},
                  React.createElement("span",{style:{fontSize:8,fontWeight:700,padding:"2px 4px",borderRadius:3,flexShrink:0,background:isF?"#fee2e2":"#d1fae5",color:isF?"#991b1b":"#065f46"}},isF?"F":"D"),
                  React.createElement("span",{style:{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",flex:1,color:act?"#1d4ed8":"#1e2533"}},sn(t)),
                  React.createElement("span",{style:{fontSize:9,color:"#9ca3af",flexShrink:0}},(schema.tables[t]||[]).length+"·"+rc)
                );
              })
            );
          })
        )
      ),
      // Main panel
      React.createElement("div",{style:{flex:1,display:"flex",flexDirection:"column",overflow:"hidden"}},
        !selected
          ?React.createElement("div",{style:{display:"flex",alignItems:"center",justifyContent:"center",flex:1,flexDirection:"column",gap:11,color:"#9ca3af"}},
            React.createElement("svg",{width:40,height:40,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:"1.3"},
              React.createElement("rect",{x:"3",y:"3",width:"7",height:"7",rx:"1"}),React.createElement("rect",{x:"14",y:"3",width:"7",height:"7",rx:"1"}),
              React.createElement("rect",{x:"3",y:"14",width:"7",height:"7",rx:"1"}),React.createElement("rect",{x:"14",y:"14",width:"7",height:"7",rx:"1"})
            ),
            React.createElement("span",{style:{fontSize:14}},"בחר טבלה מהרשימה"),
            React.createElement("div",{style:{display:"flex",gap:7,marginTop:3}},
              React.createElement("button",{onClick:()=>setView("erd"),style:{padding:"6px 14px",fontSize:11,border:"1px solid #3b82f6",borderRadius:7,background:"#eff6ff",color:"#2563eb",cursor:"pointer",fontWeight:600}},"פתח ERD →"),
              React.createElement("button",{onClick:()=>setView("sql"),style:{padding:"6px 14px",fontSize:11,border:"1px solid #7c3aed",borderRadius:7,background:"#f5f3ff",color:"#7c3aed",cursor:"pointer",fontWeight:600}},"⚡ SQL")
            )
          )
          :React.createElement(React.Fragment,null,
            React.createElement("div",{style:{background:"#fff",borderBottom:"1px solid #e2e6ea",padding:"12px 18px 0",flexShrink:0}},
              React.createElement("div",{style:{display:"flex",alignItems:"center",gap:9,marginBottom:3}},
                React.createElement(TypePill,{name:selected}),
                React.createElement("span",{style:{fontSize:14,fontWeight:700,color:"#1e2533"}},sn(selected)),
                React.createElement("span",{style:{fontSize:11,color:"#6b7280",marginRight:"auto"}},cols.length+" עמודות · "+rels.length+" קשרים"),
                React.createElement("button",{onClick:()=>setView("sql"),style:{padding:"3px 10px",fontSize:10,border:"1px solid #7c3aed",borderRadius:5,background:"#f5f3ff",color:"#7c3aed",cursor:"pointer",fontWeight:600}},"⚡ SQL"),
                React.createElement("button",{onClick:()=>setView("erd"),style:{padding:"3px 10px",fontSize:10,border:"1px solid #e2e8f0",borderRadius:5,background:"#f8fafc",color:"#64748b",cursor:"pointer"}},"ERD →")
              ),
              React.createElement("div",{style:{display:"flex"}},
                ...[["cols","עמודות ("+cols.length+")"],["rels","קשרים ("+rels.length+")"]].map(([key,label])=>
                  React.createElement("button",{key,onClick:()=>setTab(key),style:{padding:"7px 14px",fontSize:12,cursor:"pointer",border:"none",background:"none",color:tab===key?"#2563eb":"#6b7280",borderBottom:tab===key?"2px solid #2563eb":"2px solid transparent",fontWeight:tab===key?600:400}},label)
                )
              )
            ),
            React.createElement("div",{style:{flex:1,overflow:"auto",padding:16}},
              tab==="cols"&&React.createElement(React.Fragment,null,
                React.createElement("input",{value:colSearch,onChange:e=>setColSearch(e.target.value),placeholder:"סנן עמודות...",style:{padding:"5px 9px",fontSize:12,border:"1px solid #d0d5dd",borderRadius:5,marginBottom:10,width:200,outline:"none"}}),
                React.createElement("div",{style:{background:"#fff",borderRadius:7,border:"1px solid #e2e6ea",overflow:"hidden"}},
                  React.createElement("table",{style:{width:"100%",borderCollapse:"collapse",fontSize:12}},
                    React.createElement("thead",null,
                      React.createElement("tr",{style:{background:"#f8f9fa"}},
                        ...["עמודה","סוג","Max","PK"].map(h=>React.createElement("th",{key:h,style:{padding:"8px 12px",textAlign:"right",fontWeight:600,fontSize:10,color:"#6b7280",borderBottom:"1px solid #e2e6ea"}},h))
                      )
                    ),
                    React.createElement("tbody",null,
                      ...fCols.map((col,i)=>{
                        const tc=tC(col.t);
                        return React.createElement("tr",{key:i,style:{borderBottom:"1px solid #f0f2f5"}},
                          React.createElement("td",{style:{padding:"7px 12px",color:"#1e2533",fontFamily:"monospace",fontSize:11}},col.c),
                          React.createElement("td",{style:{padding:"7px 12px"}},React.createElement("span",{style:{fontSize:10,padding:"1px 6px",borderRadius:3,background:tc.bg,color:tc.c,fontFamily:"monospace"}},col.t||"—")),
                          React.createElement("td",{style:{padding:"7px 12px",color:"#9ca3af",fontSize:11}},col.ml||"—"),
                          React.createElement("td",{style:{padding:"7px 12px"}},col.pk?React.createElement("span",{style:{fontSize:9,fontWeight:700,padding:"1px 5px",borderRadius:2,background:"#dcfce7",color:"#166534"}},"PK"):React.createElement("span",{style:{color:"#d1d5db"}},"—"))
                        );
                      })
                    )
                  )
                )
              ),
              tab==="rels"&&(rels.length===0
                ?React.createElement("div",{style:{color:"#9ca3af",textAlign:"center",marginTop:50}},"אין קשרים לטבלה זו")
                :React.createElement(React.Fragment,null,
                  React.createElement("div",{style:{display:"flex",gap:14,padding:"7px 12px",background:"#fff",borderRadius:7,border:"1px solid #e5e7eb",fontSize:11,color:"#64748b",marginBottom:12,flexWrap:"wrap"}},
                    React.createElement("span",null,React.createElement("span",{style:{fontFamily:"monospace",background:"#dcfce7",color:"#166534",padding:"1px 4px",borderRadius:2,fontWeight:700,fontSize:10,marginLeft:3}},"PK"),"מפתח ראשי"),
                    React.createElement("span",null,React.createElement("span",{style:{fontFamily:"monospace",background:"#dbeafe",color:"#1e40af",padding:"1px 4px",borderRadius:2,fontWeight:700,fontSize:10,marginLeft:3}},"FK"),"מפתח זר")
                  ),
                  React.createElement("div",{style:{display:"flex",flexDirection:"column",gap:10}},
                    ...rels.map((r,i)=>React.createElement(RelCard,{key:i,rel:r,tables:schema.tables,selected,onNav:navR}))
                  )
                )
              )
            )
          )
      )
    ),
    // API Settings Modal
    showApiSettings&&React.createElement(APISettingsModal,{settings:apiSettings,onSave:saveApiSettings,onClose:()=>setShowApiSettings(false)})
  );
}

// ── API Settings Modal ───────────────────────────────────────────────────────
function APISettingsModal({settings,onSave,onClose}){
  const[s,setS]=useState({...settings});
  const[models,setModels]=useState([]);
  const[loadingModels,setLoadingModels]=useState(false);
  const[modelSearch,setModelSearch]=useState("");

  const fetchModels=async()=>{
    if(!s.openrouterKey)return;
    setLoadingModels(true);
    try{
      const r=await fetch("/api/openrouter/models",{headers:{"x-api-key":s.openrouterKey}});
      const d=await r.json();
      setModels((d.data||[]).map(m=>({id:m.id,name:m.name||m.id,ctx:m.context_length,free:m.pricing?.prompt==="0"})).sort((a,b)=>a.name.localeCompare(b.name)));
    }catch(e){setModels([]);}
    setLoadingModels(false);
  };

  const filteredModels=models.filter(m=>m.id.toLowerCase().includes(modelSearch.toLowerCase())||m.name.toLowerCase().includes(modelSearch.toLowerCase()));

  return React.createElement("div",{style:{position:"fixed",inset:0,background:"rgba(0,0,0,0.6)",zIndex:1000,display:"flex",alignItems:"center",justifyContent:"center"},onClick:e=>{if(e.target===e.currentTarget)onClose();}},
    React.createElement("div",{style:{background:"#fff",borderRadius:14,width:520,maxHeight:"85vh",display:"flex",flexDirection:"column",overflow:"hidden",boxShadow:"0 20px 60px rgba(0,0,0,0.3)"}},
      // Header
      React.createElement("div",{style:{background:"#1e2533",padding:"14px 18px",display:"flex",alignItems:"center",gap:10}},
        React.createElement("span",{style:{fontSize:16,fontWeight:700,color:"#fff"}},"🔑 הגדרות API"),
        React.createElement("span",{style:{fontSize:11,color:"#8b98b4",marginRight:"auto"}},"נדרש ליצירת שאילתות SQL"),
        React.createElement("button",{onClick:onClose,style:{background:"rgba(255,255,255,0.1)",border:"none",color:"#fff",fontSize:18,cursor:"pointer",width:26,height:26,borderRadius:5,padding:0}},"×")
      ),
      React.createElement("div",{style:{flex:1,overflowY:"auto",padding:20,display:"flex",flexDirection:"column",gap:18}},

        // Provider selector
        React.createElement("div",null,
          React.createElement("div",{style:{fontSize:12,fontWeight:700,color:"#334155",marginBottom:10}},"בחר ספק AI"),
          React.createElement("div",{style:{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}},
            [["anthropic","Anthropic Claude","מהיר ומדויק לSQL"],["openrouter","OpenRouter","גישה למאות מודלים"]].map(([id,name,desc])=>
              React.createElement("div",{key:id,onClick:()=>setS(p=>({...p,provider:id})),style:{padding:"12px 14px",borderRadius:9,border:"2px solid "+(s.provider===id?"#7c3aed":"#e2e8f0"),background:s.provider===id?"#f5f3ff":"#f8fafc",cursor:"pointer",transition:"all .15s"}},
                React.createElement("div",{style:{fontSize:13,fontWeight:700,color:s.provider===id?"#7c3aed":"#334155",marginBottom:3}},name),
                React.createElement("div",{style:{fontSize:11,color:"#94a3b8"}},desc)
              )
            )
          )
        ),

        // Anthropic settings
        s.provider==="anthropic"&&React.createElement("div",null,
          React.createElement("div",{style:{fontSize:12,fontWeight:700,color:"#334155",marginBottom:6}},"Anthropic API Key"),
          React.createElement("div",{style:{fontSize:11,color:"#94a3b8",marginBottom:8}},"השג מ: console.anthropic.com"),
          React.createElement("input",{
            type:"password",value:s.anthropicKey,onChange:e=>setS(p=>({...p,anthropicKey:e.target.value})),
            placeholder:"sk-ant-api03-...",
            style:{width:"100%",padding:"9px 12px",fontSize:13,border:"1px solid #e2e8f0",borderRadius:7,outline:"none",fontFamily:"monospace",boxSizing:"border-box"}
          }),
          s.anthropicKey&&React.createElement("div",{style:{marginTop:6,fontSize:11,color:"#16a34a"}},"✓ API Key מוגדר")
        ),

        // OpenRouter settings
        s.provider==="openrouter"&&React.createElement("div",{style:{display:"flex",flexDirection:"column",gap:14}},
          React.createElement("div",null,
            React.createElement("div",{style:{fontSize:12,fontWeight:700,color:"#334155",marginBottom:6}},"OpenRouter API Key"),
            React.createElement("div",{style:{fontSize:11,color:"#94a3b8",marginBottom:8}},"השג מ: openrouter.ai/keys"),
            React.createElement("div",{style:{display:"flex",gap:8}},
              React.createElement("input",{
                type:"password",value:s.openrouterKey,onChange:e=>setS(p=>({...p,openrouterKey:e.target.value})),
                placeholder:"sk-or-v1-...",
                style:{flex:1,padding:"9px 12px",fontSize:13,border:"1px solid #e2e8f0",borderRadius:7,outline:"none",fontFamily:"monospace"}
              }),
              React.createElement("button",{onClick:fetchModels,disabled:!s.openrouterKey||loadingModels,style:{padding:"9px 14px",fontSize:12,fontWeight:600,borderRadius:7,border:"none",background:s.openrouterKey?"#7c3aed":"#e2e8f0",color:s.openrouterKey?"#fff":"#94a3b8",cursor:s.openrouterKey?"pointer":"default",whiteSpace:"nowrap"}},
                loadingModels?"טוען...":"טען מודלים"
              )
            ),
            s.openrouterKey&&React.createElement("div",{style:{marginTop:6,fontSize:11,color:"#16a34a"}},"✓ API Key מוגדר")
          ),

          // Model selector
          React.createElement("div",null,
            React.createElement("div",{style:{fontSize:12,fontWeight:700,color:"#334155",marginBottom:6}},"בחר מודל"),
            // Manual input always available
            React.createElement("input",{
              value:s.openrouterModel,onChange:e=>setS(p=>({...p,openrouterModel:e.target.value})),
              placeholder:"anthropic/claude-sonnet-4-5",
              style:{width:"100%",padding:"9px 12px",fontSize:12,border:"1px solid #e2e8f0",borderRadius:7,outline:"none",fontFamily:"monospace",boxSizing:"border-box",marginBottom:8}
            }),
            // Loaded models list
            models.length>0&&React.createElement("div",null,
              React.createElement("input",{value:modelSearch,onChange:e=>setModelSearch(e.target.value),placeholder:"חפש מודל...",
                style:{width:"100%",padding:"6px 10px",fontSize:12,border:"1px solid #e2e8f0",borderRadius:6,outline:"none",boxSizing:"border-box",marginBottom:6}}),
              React.createElement("div",{style:{maxHeight:200,overflowY:"auto",border:"1px solid #e2e8f0",borderRadius:7}},
                filteredModels.slice(0,100).map(m=>
                  React.createElement("div",{key:m.id,onClick:()=>setS(p=>({...p,openrouterModel:m.id})),
                    style:{padding:"8px 12px",cursor:"pointer",borderBottom:"1px solid #f1f5f9",background:s.openrouterModel===m.id?"#f5f3ff":"#fff",display:"flex",alignItems:"center",gap:8}},
                    React.createElement("div",{style:{flex:1}},
                      React.createElement("div",{style:{fontSize:12,fontWeight:s.openrouterModel===m.id?700:400,color:s.openrouterModel===m.id?"#7c3aed":"#334155"}},m.name),
                      React.createElement("div",{style:{fontSize:10,color:"#94a3b8",fontFamily:"monospace"}},m.id)
                    ),
                    m.free&&React.createElement("span",{style:{fontSize:9,fontWeight:700,padding:"1px 5px",borderRadius:3,background:"#dcfce7",color:"#166534"}},"FREE"),
                    s.openrouterModel===m.id&&React.createElement("span",{style:{color:"#7c3aed",fontSize:14}},"✓")
                  )
                )
              ),
              React.createElement("div",{style:{fontSize:10,color:"#94a3b8",marginTop:4,textAlign:"center"}},filteredModels.length+" מודלים")
            ),
            models.length===0&&React.createElement("div",{style:{fontSize:11,color:"#94a3b8"}},"לחץ 'טען מודלים' כדי לראות את כל המודלים הזמינים ב-OpenRouter")
          )
        )
      ),

      // Footer
      React.createElement("div",{style:{padding:"14px 18px",borderTop:"1px solid #e2e8f0",display:"flex",gap:10,justifyContent:"flex-end",background:"#f8fafc"}},
        React.createElement("button",{onClick:onClose,style:{padding:"8px 18px",fontSize:12,borderRadius:7,border:"1px solid #e2e8f0",background:"#fff",cursor:"pointer",color:"#64748b"}},"ביטול"),
        React.createElement("button",{onClick:()=>{onSave(s);onClose();},style:{padding:"8px 18px",fontSize:12,fontWeight:700,borderRadius:7,border:"none",background:"#7c3aed",color:"#fff",cursor:"pointer"}},"שמור הגדרות")
      )
    )
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(App));