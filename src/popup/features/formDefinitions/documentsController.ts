import type {CommandResult,RuntimeMessage} from '@ac-core/shared/messages';
import {MAX_CHILD_PRINT_BATCH,validateTemplateFile,type FormTemplates,type ChildPrintReview,type DocumentReceipt,type DocumentAction} from '@ac-core/shared/documents.mjs';
interface Dependencies {send<T>(message:RuntimeMessage):Promise<CommandResult<T>>;download(content:string|Uint8Array,type:string,filename:string):void}
const input=(id:string)=>document.querySelector<HTMLInputElement>(`#${id}`)!;
const button=(id:string)=>document.querySelector<HTMLButtonElement>(`#${id}`)!;
export class FormDocumentsController {
  private form=input('document-form-id');private file=input('document-template-file');private parent=input('document-parent-submission');
  private operation=input('document-operation-id');private target=document.querySelector<HTMLElement>('#document-template-target')!;
  private plan=document.querySelector<HTMLElement>('#child-print-plan')!;private results=document.querySelector<HTMLElement>('#document-print-results')!;
  private status=document.querySelector<HTMLElement>('#document-status')!;
  private selected?:FormTemplates;private review?:ChildPrintReview;private receipt?:DocumentReceipt;private busy=false;
  private choices=new Map<number,{include:HTMLInputElement;template:HTMLSelectElement}>();
  private nested=input('document-include-nested');
  private batchField=document.querySelector<HTMLElement>('#document-batch-field')!;
  private batch=document.querySelector<HTMLSelectElement>('#document-batch-range')!;
  private pdfInput=input('document-local-pdfs');
  private pdfOrder=document.querySelector<HTMLOListElement>('#document-pdf-order')!;
  private pdfStatus=document.querySelector<HTMLElement>('#document-merge-status')!;
  private pdfFiles:File[]=[];
  private merging=false;
  constructor(private deps:Dependencies){
    this.operation.value=localStorage.getItem('ac-tools-last-document-operation')??'';
    this.form.addEventListener('input',()=>{this.selected=undefined;this.target.textContent='';this.controls();});
    this.parent.addEventListener('input',()=>this.clearReview());
    this.nested.addEventListener('change',()=>this.clearReview());
    this.batch.addEventListener('change',()=>this.renderBatch());
    this.file.addEventListener('change',()=>this.controls());
    this.operation.addEventListener('input',()=>{this.receipt=undefined;this.controls();});
    button('load-document-templates').addEventListener('click',()=>void this.run(async()=>{this.selected=await this.send<FormTemplates>({action:'templates',formId:Number(this.form.value)});this.target.textContent=`${this.selected.name} · form ${this.selected.formId}. ${this.selected.templates.map(item=>`${item.name} (ID ${item.id})`).join('; ')}`;this.status.textContent='Loaded form templates. Choose a Word file to upload.';}));
    button('upload-document-template').addEventListener('click',()=>void this.run(()=>this.upload()));
    button('review-child-print').addEventListener('click',()=>void this.run(()=>this.loadReview()));
    button('start-child-print').addEventListener('click',()=>void this.run(()=>this.print()));
    button('refresh-document-receipt').addEventListener('click',()=>void this.run(async()=>{const receipt=await this.send<DocumentReceipt|undefined>({action:'receipt',operationId:this.operation.value.trim()});if(!receipt)throw new Error('No receipt found for this operation.');this.showReceipt(receipt);}));
    button('download-document-receipt').addEventListener('click',()=>{if(this.receipt)this.deps.download(JSON.stringify(this.receipt,null,2),'application/json',`alayacare-document-receipt-${this.receipt.operationId}.json`);});
    this.pdfInput.addEventListener('change',()=>{
      this.pdfFiles.push(...Array.from(this.pdfInput.files ?? []));
      this.pdfInput.value='';
      this.pdfStatus.textContent='';
      this.updatePdfOrder();
    });
    button('document-clear-pdfs').addEventListener('click',()=>{
      this.pdfFiles=[];
      this.pdfStatus.textContent='';
      this.updatePdfOrder();
    });
    button('document-merge-pdfs').addEventListener('click',()=>void this.downloadCombinedPdf());
    this.controls();
  }
  private controls(){
    for(const id of ['load-document-templates','review-child-print','refresh-document-receipt'])button(id).disabled=this.busy;
    for(const item of [this.form,this.file,this.parent,this.operation,this.nested,this.batch])item.disabled=this.busy;
    for(const {include,template} of this.choices.values()){
      include.disabled=this.busy||!template.options.length;
      template.disabled=this.busy||!include.checked;
    }
    button('upload-document-template').disabled=this.busy||!this.selected||!this.file.files?.length;
    const selected=[...this.choices.values()].filter(choice=>choice.include.checked);
    button('start-child-print').disabled=this.busy||!this.review||!selected.length||selected.some(choice=>!choice.template.value);
    button('start-child-print').textContent=selected.length?`Generate ${selected.length} PDF${selected.length===1?'':'s'}`:'Generate PDFs';
    button('download-document-receipt').disabled=!this.receipt;
  }
  private async send<T>(payload:DocumentAction):Promise<T>{const result=await this.deps.send<T>({type:'ac/popup/form-documents',payload});if(!result.ok)throw new Error(result.error??'Document operation failed.');return result.data as T;}
  private async run(action:()=>Promise<void>){if(this.busy)return;this.busy=true;this.status.textContent='Working in the signed-in UAT session…';this.controls();try{await action();}catch(error){this.status.textContent=error instanceof Error?error.message:'Inspect the document receipt before retrying.';}finally{this.busy=false;this.controls();}}
  private newOperation(){const id=crypto.randomUUID();this.operation.value=id;localStorage.setItem('ac-tools-last-document-operation',id);return id;}
  private async upload(){
    const file=this.file.files?.[0],target=this.selected;if(!file||!target)return;
    if(file.size>10_000_000)throw new Error('Choose a Word template under 10 MB.');
    const bytes=new Uint8Array(await file.arrayBuffer());let binary='';for(let offset=0;offset<bytes.length;offset+=8192)binary+=String.fromCharCode(...bytes.subarray(offset,offset+8192));
    const content=validateTemplateFile({fileName:file.name,base64:btoa(binary)});
    const operationId=this.newOperation();
    this.file.value='';this.selected=undefined;
    this.showReceipt(await this.send<DocumentReceipt>({action:'upload',operationId,formId:target.formId,schemaId:target.schemaId,...content}));
  }
  private async loadReview(){
    this.clearReview();
    this.review=await this.send<ChildPrintReview>({action:'review-print',parentSubmissionId:Number(this.parent.value),includeNested:this.nested.checked});
    this.batch.replaceChildren();
    for(let start=0;start<this.review.entries.length;start+=MAX_CHILD_PRINT_BATCH){
      const option=document.createElement('option');
      option.value=String(start);
      option.textContent=`Entries ${start+1}–${Math.min(start+MAX_CHILD_PRINT_BATCH,this.review.entries.length)}`;
      this.batch.append(option);
    }
    this.batchField.hidden=this.review.entries.length<=MAX_CHILD_PRINT_BATCH;
    this.renderBatch();
    const scope=this.review.includeNested?'direct and nested':'direct';
    this.status.textContent=`Reviewed ${this.review.entries.length} ${scope} child entries. Choose the entries and templates to print.`;
  }
  private clearReview(){
    this.review=undefined;this.choices.clear();this.plan.replaceChildren();
    this.batchField.hidden=true;
    this.controls();
  }
  private renderBatch(){
    this.choices.clear();this.plan.replaceChildren();
    const start=Number(this.batch.value);
    for(const entry of this.review?.entries.slice(start,start+MAX_CHILD_PRINT_BATCH)??[]){
      const row=document.createElement('div');
      const label=document.createElement('label');
      const include=document.createElement('input');
      const template=document.createElement('select');
      const name=`Entry ${entry.submissionId} · ${entry.formName}${entry.depth && entry.depth>1?` · child of ${entry.parentSubmissionId}`:''}`;
      include.type='checkbox';include.checked=entry.templates.length>0;
      include.addEventListener('change',()=>this.controls());
      label.className='check-row';
      label.append(include,name);
      template.className='input';
      template.setAttribute('aria-label',`Template for ${name}`);
      for(const item of entry.templates){
        const option=document.createElement('option');
        option.value=String(item.id);option.textContent=`${item.name} · template ${item.id}`;option.selected=item.isDefault;
        template.append(option);
      }
      row.append(label,entry.templates.length?template:'No available templates');
      this.plan.append(row);
      this.choices.set(entry.submissionId,{include,template});
    }
    this.controls();
  }
  private async print(){
    const review=this.review;if(!review)return;
    const operationId=this.newOperation();
    // Consume the review before starting; repeated clicks cannot create the same batch twice.
    this.review=undefined;
    const choices=[...this.choices].filter(([,choice])=>choice.include.checked).map(([submissionId,choice])=>({submissionId,templateId:Number(choice.template.value)}));
    this.showReceipt(await this.send<DocumentReceipt>({action:'start-print',operationId,parentSubmissionId:review.parentSubmissionId,digest:review.digest,includeNested:review.includeNested,choices}));
    if(this.receipt?.kind==='print')this.showReceipt(await this.send<DocumentReceipt>({action:'receipt',operationId}));
  }
  private showReceipt(receipt:DocumentReceipt){
    this.receipt=receipt;this.operation.value=receipt.operationId;this.results.replaceChildren();
    this.status.textContent=`${receipt.kind} ${receipt.status}. ${receipt.templateId?`Template ${receipt.templateId} on form ${receipt.formId}. `:''}${receipt.errors.join(' ')}${receipt.status==='running'?' Refresh to check existing PDF jobs.':''}`;
    for(const job of receipt.jobs??[]){const row=document.createElement('p');row.textContent=`Entry ${job.submissionId}: ${job.status}. `;if(job.url){const link=document.createElement('a');link.href=job.url;link.target='_blank';link.rel='noopener';link.textContent='Open native PDF';row.append(link);}this.results.append(row);}
  }
  private updatePdfOrder(){
    this.pdfOrder.replaceChildren(...this.pdfFiles.map(file=>{
      const item=document.createElement('li');
      item.textContent=file.name;
      return item;
    }));
    this.pdfInput.disabled=this.merging;
    button('document-merge-pdfs').disabled=this.merging||this.pdfFiles.length<2;
    button('document-clear-pdfs').disabled=this.merging||!this.pdfFiles.length;
  }
  private async downloadCombinedPdf(){
    if(this.merging||this.pdfFiles.length<2)return;
    this.merging=true;
    this.updatePdfOrder();
    this.pdfStatus.textContent='Combining printed PDFs…';
    try{
      const {mergePrintedPdfs}=await import('./mergePrintedPdfs');
      const {bytes,pages}=await mergePrintedPdfs(this.pdfFiles);
      this.deps.download(bytes,'application/pdf','alayacare-combined-child-forms.pdf');
      this.pdfStatus.textContent=`Downloaded ${pages} pages from ${this.pdfFiles.length} files.`;
    }catch(error){
      this.pdfStatus.textContent=error instanceof Error?error.message:'Could not combine the selected PDFs.';
    }finally{
      this.merging=false;
      this.updatePdfOrder();
    }
  }
}
