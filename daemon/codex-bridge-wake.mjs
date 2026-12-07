// Each lane has its own latched wakeup. Notifications are hints; a timeout
// still runs the authoritative spool/queue reader after dropped OS events.
export class WakeSignal {
  #pending = false;
  #resume;

  notify() {
    if(this.#resume)this.#resume();
    else this.#pending=true;
  }

  wait(ms) {
    if(this.#pending){this.#pending=false;return Promise.resolve();}
    return new Promise(resolve=>{
      const resume=()=>{
        clearTimeout(timer);
        this.#resume=undefined;
        resolve();
      };
      const timer=setTimeout(resume,ms);
      this.#resume=resume;
    });
  }
}
