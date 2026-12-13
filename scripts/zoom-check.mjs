import {chromium,expect} from '@playwright/test'
import fs from 'node:fs/promises'
const browser=await chromium.launch(),context=await browser.newContext({viewport:{width:1440,height:900}}),page=await context.newPage()
await page.goto('http://127.0.0.1:5173/');await page.locator('[data-scene-ready="true"]').waitFor()
await page.evaluate(()=>{document.documentElement.style.zoom='2'})
await page.getByRole('button',{name:'Ürünü incele',exact:true}).click();await expect(page.getByRole('dialog')).toBeVisible();console.log('Opened product',await page.getByRole('dialog').getByRole('heading').innerText());await page.screenshot({path:'evidence/zoom-200-before-select.png'});await page.locator('.sizes button').first().click();await page.getByRole('button',{name:'Demo sepete ekle',exact:true}).click();await expect(page.getByRole('button',{name:'Sepete eklendi',exact:true})).toBeVisible();await page.screenshot({path:'evidence/zoom-200-product.png'});await page.keyboard.press('Escape');await page.getByRole('button',{name:'Demo sepet, 1 ürün',exact:true}).click();await page.getByRole('button',{name:'Demoyu tamamla'}).click();await expect(page.getByText('Seçkiniz hazır.')).toBeVisible();await page.screenshot({path:'evidence/zoom-200-summary.png'})
await fs.writeFile('evidence/zoom-results.json',JSON.stringify({status:'PASS',method:'Chromium CSS layout zoom 2 (200%); native browser toolbar zoom unavailable in embedded browser',actions:['open product','choose size','add to cart','close panel','open cart','complete local demo']},null,2));await browser.close()

