"""Turn Mrs Beeton's Book of Household Management (1861, Project Gutenberg #10136, public domain)
into pipeline/data/beeton.json: one entry per recipe with ingredients, method, time, cost, season, servings and note."""
import re, json, sys, urllib.request
from pathlib import Path
SRC = 'https://raw.githubusercontent.com/GITenberg/The-Book-of-Household-Management_10136/master/10136.txt'
text = urllib.request.urlopen(SRC).read().decode('utf-8', 'replace') if len(sys.argv) < 2 else Path(sys.argv[1]).read_text()
text = text.replace('\r\n', '\n')
start = text.find('ALMOND SOUP.'); end = text.find('*** END OF')
text = text[start:end if end > 0 else None]
lines = text.split('\n')

def clean(s):
    s = re.sub(r'\s+', ' ', s).strip()
    s = s.replace('_', '')
    return s

recipes = []
HEAD = re.compile(r'^(\d+)\.(?:--)?\s*INGREDIENTS\.?\s*-+')
heads = [i for i, l in enumerate(lines) if HEAD.match(l)]
for k, i in enumerate(heads):
    # the title is the last capitalised line above
    j = i - 1
    while j > 0 and not lines[j].strip(): j -= 1
    title = re.sub(r'\s*\(.*?\)\s*', ' ', lines[j].strip()).strip().rstrip('.').strip()
    bare = re.sub(r'[^A-Za-z]', '', title)
    if not title or len(title) > 90 or title.startswith('[') or not bare or sum(c.isupper() for c in bare) / len(bare) < 0.8:
        continue
    stop = heads[k + 1] - 1 if k + 1 < len(heads) else min(len(lines), i + 120)
    # walk back from the next recipe's ingredients to its title
    while stop > i and lines[stop].strip() and lines[stop].strip().upper() == lines[stop].strip(): stop -= 1
    block = lines[i:stop]
    paras, cur = [], []
    for l in block + ['']:
        if l.strip(): cur.append(l)
        elif cur: paras.append(cur); cur = []
    num = int(HEAD.match(block[0]).group(1))
    rec = {'n': num, 'title': title.title().replace("'S ", "'s ").replace(' A ', ' a ').replace(' Of ', ' of ').replace(' The ', ' the ').replace(' And ', ' and ').replace(' In ', ' in ').replace(' To ', ' to ').replace(' With ', ' with ').replace(' Or ', ' or ').replace(' La ', ' la ').replace(' A La ', ' à la ').replace(' Au ', ' au '),
           'ingredients': '', 'mode': [], 'time': '', 'cost': '', 'seasonable': '', 'sufficient': '', 'note': ''}
    for p in paras:
        raw = ' '.join(x.strip() for x in p)
        indented = all(x.startswith('    ') for x in p)
        if HEAD.match(raw):
            rec['ingredients'] = clean(HEAD.sub('', raw))
        elif raw.startswith('_Mode_') or (rec['ingredients'] and not rec['time'] and not indented and not raw.startswith('_') and not raw.startswith('[') and rec['mode']):
            rec['mode'].append(clean(re.sub(r'^_Mode_\.--', '', raw)))
        elif raw.startswith('_Time_') or '_Average cost_' in raw:
            t = re.search(r'_Time_\.?--(.*?)(?:_Average cost_|$)', raw); c = re.search(r'_Average cost_,?\s*(.*)$', raw)
            if t: rec['time'] = clean(t.group(1)).rstrip('.')
            if c: rec['cost'] = clean(c.group(1)).rstrip('.')
        elif raw.startswith('_Seasonable_'):
            rec['seasonable'] = clean(raw.replace('_Seasonable_', 'Seasonable')).rstrip('.')
        elif raw.startswith('_Sufficient_'):
            rec['sufficient'] = clean(raw.replace('_Sufficient_', 'Sufficient')).rstrip('.')
        elif indented and not rec['note'] and re.match(r'^[A-Z][A-Z \-\'’]+\.--', raw.strip()):
            m = re.match(r'^([A-Z][A-Z \-\'’]+)\.--(.*)$', raw.strip())
            rec['note'] = clean(m.group(2)); rec['noteTitle'] = m.group(1).title()
    if len(re.sub(r'[^A-Za-z]', '', rec['title'])) >= 4 and not re.fullmatch(r'[IVXLC]+', rec['title'].upper()) and rec['ingredients'] and rec['mode'] and len(' '.join(rec['mode'])) > 80:
        recipes.append(rec)

out = Path(__file__).resolve().parent.parent / 'pipeline/data/beeton.json'
out.write_text(json.dumps(recipes, ensure_ascii=False, separators=(',', ':')))
print(len(recipes), 'recipes;', sum(1 for r in recipes if r['note']), 'with notes;', sum(1 for r in recipes if r['seasonable']), 'with seasons;', round(out.stat().st_size / 1e6, 2), 'MB')
