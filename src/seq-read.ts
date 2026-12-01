import type {ISeqFileOperations,ISeqFileReadTransaction} from '@nestos/vfs-core';

export async function readSeqSnapshot<T>(seq:ISeqFileOperations,path:string,
    read:(tx:ISeqFileReadTransaction)=>Promise<T>):Promise<T>{
    if(seq.readTransaction){
        try{return await seq.readTransaction(read,path);}
        catch(error){
            const reason=error as {code?:string;message?:string};
            if(reason.code!=='ECAPABILITY'||!reason.message?.includes('seq.readTransaction'))throw error;
        }
    }
    return seq.transaction!(read);
}
