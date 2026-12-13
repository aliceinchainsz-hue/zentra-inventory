import {chromium} from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import fs from 'node:fs/promises'
const browser=await chromium.launch(),context=await browser.newContext({viewport:{width:1440,height:900}}),page=await context.newPage(),results=[]
await page.goto('http://127.0.0.1:5173/');await page.locator('[data-scene-ready="true"]').waitFor()
async function scan(label){if(['product','cart','mobile-menu'].includes(label))await page.getByRole('dialog').waitFor();await page.emulateMedia({reducedMotion:'reduce'});const r=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();results.push({label,violations:r.violations.map(v=>({id:v.id,impact:v.impact,description:v.description,nodes:v.nodes.map(n=>({target:n.target,summary:n.failureSummary}))}))})}
await scan('desktop');await page.getByRole('button',{name:'Ürünü incele',exact:true}).click();await scan('product');await page.getByRole('button',{name:'38',exact:true}).click();await page.getByRole('button',{name:'Demo sepete ekle',exact:true}).click();await page.keyboard.press('Escape');await page.getByRole('button',{name:/^Demo sepet,/}).click();await scan('cart');await page.keyboard.press('Escape');await page.setViewportSize({width:390,height:844});await scan('mobile');await page.getByRole('button',{name:'Menüyü aç'}).click();await scan('mobile-menu');await page.keyboard.press('Escape');await fs.writeFile('evidence/accessibility.json',JSON.stringify(results,null,2));console.log(JSON.stringify(results));await browser.close()


