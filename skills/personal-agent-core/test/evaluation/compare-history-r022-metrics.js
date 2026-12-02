/** Summarize current and original B0 retrieval metrics with unchanged case coordinates. */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { mean } from './score.js'
const [root] = process.argv.slice(2)
const load=directory=>readFileSync(path.join(directory,'retrieval.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
const versions={B0:load(path.join(import.meta.dirname,'results/b0-retrieval-2026-11-19')),R021:load(path.join(root,'fixed-control')),R022:load(path.join(root,'fixed-release'))}
const summary={}
for(const lane of ['history','memory','discovery'])for(const metric of ['taskRecall','taskMrr','evidenceRecall','memoryRecall']){
 const grouped=Object.fromEntries(Object.entries(versions).map(([version,rows])=>[version,rows.filter(row=>row.lane===lane&&row[metric]!==null)]))
 if(!grouped.R022.length)continue
 summary[lane+'/'+metric]=Object.fromEntries(Object.entries(grouped).map(([version,rows])=>[version,{observations:rows.length,mean:mean(rows.map(row=>row[metric]))}]))
}
writeFileSync(path.join(root,'cumulative.json'),JSON.stringify(summary,null,2)+'\n')
