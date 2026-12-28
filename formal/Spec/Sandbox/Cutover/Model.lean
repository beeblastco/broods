import Spec.Statements

/-!
The switch of one managed workspace from objects in the platform bucket to file system disks: each request
a process sends is one step, so two calls interleave in every order. Mirrors `FileSystemDisk` in
`packages/convex/model/fileSystem.ts`, `workspace/legacyImport.ts`, core's `shared/legacy-import.ts` and the
two that delete files for good: `cleanupChannelPartitions` and `accounts/cleanup.ts`.
-/

namespace Spec.Sandbox.Cutover

/-- One name of a path: `fs-<40 hex>`, or any other. Names 0 and 1 are `agent` and `users`. -/
inductive Part where
  | hash (n : Nat)
  | name (n : Nat)
  deriving DecidableEq, Repr

/-- An object's key below the workspace's prefix. -/
abbrev Key := List Part

/-- The folder one disk holds: empty for the shared disk, else pairs of a name and a hash. -/
abbrev Folder := List Part

/-- `PRIVATE_FOLDERS`: the keys an import leaves out, as another disk's. -/
def hidden : Key → Bool
  | _ :: .hash _ :: _ :: _ => true
  | _ => false

/-- What is left of a key below a folder; none when it is not inside. -/
def below : Folder → Key → Option Key
  | [], key => some key
  | _ :: _, [] => none
  | a :: folder, b :: key => if a = b then below folder key else none

/-- The import rule of one disk: the keys below its folder, less the private folders inside. -/
def takes (folder : Folder) (key : Key) : Bool :=
  match below folder key with
  | some rest => rest != [] && !hidden rest
  | none => false

/-- The shape `isolatedFolderCandidates` accepts, at any depth. -/
def isFolder : Folder → Bool
  | [] => true
  | _ :: .hash _ :: rest => isFolder rest
  | _ => false

/-- A key under a folder's prefix, the private folders inside included. -/
def inside (folder : Folder) (key : Key) : Bool :=
  match below folder key with
  | some rest => rest != []
  | none => false

/-- The folder whose disk takes a key. -/
def owner : Key → Folder
  | a :: .hash h :: b :: rest => a :: .hash h :: owner (b :: rest)
  | _ => []

/-- `rollout` is a second core that runs beside the first while a new version comes up. -/
inductive Proc where
  | core
  | rollout
  | convex
  deriving DecidableEq, Repr

/-- A setting that names a bucket: `right` is the one with the old files, `wrong` any other. -/
inductive Setting where
  | unset
  | right
  | wrong
  deriving DecidableEq, Repr

/-- `LEGACY_WORKSPACE_BUCKET`, `FILESYSTEM_BUCKET_NAME`, and what `importLegacyFilesWith` was given. -/
structure Settings where
  legacy : Setting := .unset
  platform : Setting := .unset
  keys : Bool := true
  folders : Bool := true
  deriving DecidableEq, Repr

/-- What a process remembers: `noOldFiles` and `openedDisks`. `settled`, the disks whose import it saw
end, is what the code once kept and a control keeps still. -/
structure Memory where
  noOld : Bool := false
  settled : List Folder := []
  opened : List Folder := []
  deriving DecidableEq, Repr

/-- An object in the old bucket; a put under the same key is a new version. -/
structure Object where
  key : Key
  version : Nat
  deriving DecidableEq, Repr

/-- An object an import listed, and whether its bytes are in the file server's store. -/
structure Item where
  key : Key
  version : Nat
  copied : Bool := false
  deriving DecidableEq, Repr

inductive Phase where
  | listing
  | copying
  | complete
  deriving DecidableEq, Repr

/-- A file system disk. `phase` is none for one made without an import; `source` is the bucket it asked for. -/
structure Disk where
  phase : Option Phase := none
  source : Setting := .unset
  items : List Item := []
  written : List Key := []
  removed : List Key := []
  fresh : Bool := true
  deleting : Bool := false
  deriving DecidableEq, Repr

/-- `make` is `create()` alone, `mount` a sandbox command, `list` and `write` calls of the file API. -/
inductive Op where
  | make
  | mount
  | list
  | write (key : Key)
  deriving DecidableEq, Repr

/-- Where a call goes on once `create()` returned. -/
inductive After where
  | done
  | look
  | file
  | open
  | again
  deriving DecidableEq, Repr

/-- The answer a call waits for. The bucket a request names is fixed when it is sent. -/
inductive Wait where
  | openStatus
  | openFolders (bucket : Setting)
  | makeBytes (bucket : Setting)
  | makeFolders (bucket : Setting)
  | makeStatus
  | mintFolders (bucket : Setting)
  | makeKeys (bucket : Setting)
  | put (source : Option Setting)
  | file
  deriving DecidableEq, Repr

/-- A running call. `via` is the process that makes a missing disk for it (`openImport(make)`), and
`maker` the one whose `create()` runs. `again` is a write that made its disk already. -/
structure Call where
  proc : Proc
  folder : Folder
  op : Op
  via : Option Proc := none
  maker : Proc := proc
  after : After := .done
  again : Bool := false
  wait : Wait := .openStatus
  deriving DecidableEq, Repr

/-- A state of a folder's disk: `identity`, which a disk made again has not, and `head_seq`, which every write
raises. -/
structure Mark where
  born : Nat := 0
  seq : Nat := 0
  deriving DecidableEq, Repr

/-- The next request of a cleanup. `mark` reads the state of a conversation's disk, `trash` asks for one that
is not there whether its workspace was deleted, which none is here, and `made` whether one is there after all. `look` is the search for old files of a core without the setting; `list` asks for the page
after the keys `seen`, and `delete` takes the page it got. -/
inductive Sweep where
  | mark
  | made
  | look (bucket : Setting)
  | keys (bucket : Setting)
  | list (bucket : Setting) (seen : List Key)
  | delete (bucket : Setting) (page seen : List Key) (more : Bool)
  | disks
  | drop (folders : List Folder)
  | trash
  deriving DecidableEq, Repr

/-- What core deletes for good: the folder of an ended conversation, whose disk is purged, or with
`account` the whole workspace, whose disks go to the file server's trash. `bucket` is the old one it began with, and
`tries` are those left after this one. -/
structure Cleanup where
  folder : Folder
  account : Bool := false
  bucket : Setting := .unset
  tries : Nat := 0
  /-- How often a conversation's folder is still tried again when a run of before the end changes it. -/
  passes : Nat := 0
  /-- The disk as this pass found it; none when there was no disk. -/
  seen : Option Mark := none
  /-- A ghost: the disk's state at the first message since the conversation ended. -/
  reopened : Option Mark := none
  next : Sweep := .disks
  deriving DecidableEq, Repr

/-- The folders a cleanup deletes the disk of. -/
def Cleanup.covers (c : Cleanup) (folder : Folder) : Bool := c.account || folder == c.folder

/-- Two ghosts: `moved`, the keys `deleteSource` took out of the bucket while a disk holds them, and
`ended`, the folders whose conversation or account was deleted. -/
structure State where
  settings : Proc → Settings
  memory : Proc → Memory := fun _ => {}
  bucket : List Object
  made : List Folder := []
  disk : Folder → Option Disk := fun _ => none
  trash : Folder → Bool := fun _ => false
  calls : Nat → Option Call := fun _ => none
  cleanups : Nat → Option Cleanup := fun _ => none
  moved : Folder → List Key := fun _ => []
  ended : Folder → Bool := fun _ => false
  marks : Folder → Mark := fun _ => {}
  /-- The state that the last purge of a conversation's folder named. It may arrive again at any time. -/
  sent : Folder → Option Mark := fun _ => none

/-- How a request went: `late` landed but its answer did not, `away` is the file server without the bucket, or S3
that deletes only the first object of a page. -/
inductive Net where
  | ok
  | lost
  | late
  | away
  deriving DecidableEq, Repr

inductive Input where
  | configure (p : Proc) (settings : Settings)
  | restart (p : Proc)
  | begin (id : Nat) (p : Proc) (folder : Folder) (op : Op) (via : Option Proc)
  | answer (id : Nat) (net : Net)
  /-- A mounted sandbox writes a file, or removes it. -/
  | edit (folder : Folder) (key : Key) (remove : Bool)
  /-- The file server copies what it can. -/
  | copy (folder : Folder)
  | expire (folder : Folder)
  | refreshKeys
  /-- An operator has the file server delete a disk now, not to its trash. -/
  | purge (folder : Folder)
  /-- The old version still writes, or deletes. -/
  | oldPut (object : Object)
  | oldDelete (key : Key)
  | verify
  /-- `failsAt` is the delete request that does not go through. -/
  | deleteSource (failsAt : Option Nat)
  /-- One delete request of an earlier `deleteSource`, with anything between the two. -/
  | deleteLate (folder : Folder)
  /-- A conversation ends, or with none the account is deleted: core begins a cleanup. -/
  | cleanup (id : Nat) (folder : Option Folder)
  /-- A message comes in the conversation of the folder; what its run does are inputs of their own. -/
  | message (folder : Folder)
  /-- The last purge that a cleanup sent for the folder arrives once more. -/
  | again (folder : Folder)
  /-- The request of a cleanup is answered. -/
  | sweep (id : Nat) (net : Net)
  deriving DecidableEq, Repr

/-- What a caller gets. `answered` has the old files shown, and the keys written or removed since. -/
inductive Effect where
  | refused (id : Nat)
  | made (id : Nat)
  | wrote (id : Nat)
  | answered (id : Nat) (folder : Folder) (shown edited : List Key)
  | reports (verified : List Bool)
  | sourceDeleted (objects : Nat)
  | operatorRefused
  | cleaned (id : Nat)
  | cleanupFailed (id : Nat)
  /-- The folder is used again, or a run of before the end still writes to it. -/
  | cleanupLeft (id : Nat)
  deriving DecidableEq, Repr

/-- The rules a control breaks one at a time; the code is all of them. -/
structure Rules where
  /-- `assertNoOldFiles` looks in the platform bucket before a first disk without an import. -/
  looks : Bool := true
  /-- An import leaves out the private folders inside. -/
  hides : Bool := true
  /-- `deleteSource` verifies every disk first. -/
  verifies : Bool := true
  /-- A process that saw an import end never asks about that disk again, as the code once did. -/
  keepsSettled : Bool := false
  /-- A process that opened a disk never looks at it again during the cutover, as the code once did. -/
  keepsOpened : Bool := false
  /-- A cleanup deletes the old objects before the disk; the code once did it the other way round. -/
  objectsFirst : Bool := true
  /-- A cleanup that cannot delete the old objects leaves the disk. -/
  keepsDisk : Bool := true
  /-- A cleanup without the setting fails while there are old files; the code once passed it over. -/
  looksAtEnd : Bool := true
  /-- `assertNoOldFiles` also looks when `LEGACY_WORKSPACE_BUCKET` names another bucket. -/
  checksName : Bool := true
  /-- A cleanup asks for a new message after it read the disk's state, not only when it begins. -/
  asksAgain : Bool := true
  /-- It names the state it read, and the file server deletes only that one. -/
  namesSeq : Bool := true
  /-- It names the disk too, as one made again counts from 0. -/
  namesDisk : Bool := true
  deriving DecidableEq, Repr

def set {α β : Type} [DecidableEq α] (f : α → β) (a : α) (b : β) : α → β :=
  fun x => if x = a then b else f x

def Disk.edited (d : Disk) : List Key := d.written ++ d.removed

/-- The old files a disk shows as they were. -/
def Disk.shown (d : Disk) : List Key := (d.items.map (·.key)).filter (!d.edited.contains ·)

/-- An import a verify looks at: `diskSummary` leaves out a complete one of nothing. -/
def Disk.imports (d : Disk) : Bool :=
  d.phase.isSome && !(d.phase == some .complete && d.items.isEmpty)

def holds (bucket : List Object) (item : Item) : Bool :=
  bucket.any fun o => o.key == item.key && o.version == item.version

/-- The file server's verify: complete, and each copied object is as it was listed, or already deleted. -/
def Disk.verified (bucket : List Object) (d : Disk) : Bool :=
  d.phase == some .complete && d.items.all fun item =>
    !item.copied || holds bucket item || (d.deleting && !bucket.any (·.key == item.key))

/-- The file server lists the bucket for a new import. -/
def listed (R : Rules) (s : State) (source : Setting) (folder : Folder) : Disk :=
  let mine := if source = .right then s.bucket.filter fun o =>
    takes folder o.key || (!R.hides && folder == [] && o.key != []) else []
  { phase := some (if mine.isEmpty then .complete else .copying), source := source,
    items := mine.map fun o => { key := o.key, version := o.version } }

def State.putDisk (s : State) (folder : Folder) (d : Disk) : State :=
  { s with disk := set s.disk folder (some d),
           made := if s.made.contains folder then s.made else s.made ++ [folder] }

/-- The file server deletes a disk now, or moves it to its trash. -/
def State.drop (s : State) (folder : Folder) (toTrash : Bool) : State :=
  { s with disk := set s.disk folder none, made := s.made.erase folder, moved := set s.moved folder [],
           trash := set s.trash folder (toTrash && (s.trash folder || (s.disk folder).isSome))
           marks := set s.marks folder { born := (s.marks folder).born + 1 } }

/-- The disk took a write or a removal. -/
def State.changed (s : State) (folder : Folder) : State :=
  { s with marks := set s.marks folder { s.marks folder with seq := (s.marks folder).seq + 1 } }

def State.waitFor (s : State) (id : Nat) (c : Call) (w : Wait) : State × List Effect :=
  ({ s with calls := set s.calls id (some { c with wait := w }) }, [])

def State.finish (s : State) (id : Nat) (e : Effect) : State × List Effect :=
  ({ s with calls := set s.calls id none }, [e])

def State.remember (s : State) (p : Proc) (m : Memory) : State :=
  { s with memory := set s.memory p m }

def State.open (s : State) (p : Proc) (folder : Folder) : State :=
  s.remember p { s.memory p with opened := folder :: (s.memory p).opened }

/-- Whether `assertNoOldFiles` looks in the platform bucket: the process does not know yet that it holds
no old files, and the setting does not name it. -/
def State.mustLook (R : Rules) (s : State) (p : Proc) : Bool :=
  let here := s.settings p
  !(s.memory p).noOld && here.platform != .unset &&
    (here.legacy == .unset || (R.checksName && here.legacy != here.platform))

/-- `create()` and `#legacyImport` up to their first request. -/
def enterMake (R : Rules) (s : State) (id : Nat) (c : Call) : State × List Effect :=
  let here := s.settings c.maker
  let memory := s.memory c.maker
  if R.keepsSettled && memory.settled.contains c.folder then s.waitFor id c (.put none)
  else if here.legacy = .unset then
    if R.looks && s.mustLook R c.maker then s.waitFor id c (.makeBytes here.platform)
    else s.waitFor id c (.put none)
  else s.waitFor id c .makeStatus

/-- A call of the file API: `openImport` asks for the disk's status, or the process opened it before. -/
def enterFile (R : Rules) (s : State) (id : Nat) (c : Call) : State × List Effect :=
  if (s.memory c.proc).opened.contains c.folder &&
      (R.keepsOpened || (s.settings c.proc).legacy = .unset) then s.waitFor id c .file
  else s.waitFor id c .openStatus

/-- After `create()`: a call on a disk that is there. The file call after `openImport(make)`, or
the write sent again, looks at the disk again. -/
def afterMake (R : Rules) (s : State) (id : Nat) (c : Call) : State × List Effect :=
  match c.after with
  | .done => s.finish id (.made id)
  | .look => enterFile R s id { c with via := none, maker := c.proc }
  | .file => s.waitFor id c .file
  | .open => (s.open c.proc c.folder).waitFor id c .file
  | .again => enterFile R s id { c with via := none, maker := c.proc, again := true }

/-- `openImport` once it has the status. -/
def openStatus (R : Rules) (s : State) (id : Nat) (c : Call) : State × List Effect :=
  let here := s.settings c.proc
  let phase := (s.disk c.folder).map (·.phase)
  let unready := phase = none || phase = some (some .listing)
  match c.via, unready with
  | some q, true => enterMake R s id { c with maker := q, after := .look }
  | _, _ =>
    if phase = none && here.legacy = .unset then
      if !(R.looks && s.mustLook R c.proc) then s.waitFor id c .file
      else if !here.folders then s.finish id (.refused id)
      else s.waitFor id c (.openFolders here.platform)
    else if phase = none || (unready && here.legacy != .unset && here.keys) then
      enterMake R s id { c with maker := c.proc, after := .open }
    else if unready then s.finish id (.refused id)
    else
      let s := s.open c.proc c.folder
      if c.via.isSome then enterFile R s id { c with via := none } else s.waitFor id c .file

/-- The answer of the platform bucket's listing in `assertNoOldFiles`; `next` is what waits for it. -/
def noOldFiles (s : State) (id : Nat) (c : Call) (p : Proc) (bucket : Setting) (next : Wait) :
    State × List Effect :=
  if bucket = .right && !s.bucket.isEmpty then s.finish id (.refused id)
  else (s.remember p { s.memory p with noOld := true }).waitFor id c next

/-- The request for keys to the old bucket, by a process that has some for a first disk. Core refuses when
the setting went away since; Convex asks. -/
def mintKeys (s : State) (id : Nat) (c : Call) : State × List Effect :=
  let bucket := (s.settings c.maker).legacy
  if !(s.settings c.maker).keys then s.finish id (.refused id)
  else if c.maker != .convex && bucket = .unset then s.finish id (.refused id) else s.waitFor id c (.makeKeys bucket)

/-- `#legacyImport` once it has the disk's status. -/
def makeStatus (R : Rules) (s : State) (id : Nat) (c : Call) : State × List Effect :=
  let here := s.settings c.maker
  match s.disk c.folder with
  | none =>
    if !(R.looks && s.mustLook R c.maker) then mintKeys s id c
    else if !here.folders then s.finish id (.refused id)
    else s.waitFor id c (.mintFolders here.platform)
  | some d =>
    if !here.keys then s.waitFor id c (.put none)
    else if d.phase = none || d.phase = some .complete then
      let memory := s.memory c.maker
      let settled := if R.keepsSettled then c.folder :: memory.settled else memory.settled
      (s.remember c.maker { memory with settled := settled }).waitFor id c (.put none)
    else if d.phase = some .copying && d.fresh then s.waitFor id c (.put none)
    else mintKeys s id c

/-- The file server's answer to a create: the disk as it is then, and whether the caller may use it. One in the
trash is refused. -/
def putAnswer (R : Rules) (s : State) (folder : Folder) (source : Option Setting) (away : Bool) :
    State × Bool :=
  if s.trash folder then (s, false) else match source, s.disk folder with
  | none, none => (s.putDisk folder {}, true)
  | none, some d => (s, d.phase != some .listing)
  | some .unset, _ => (s, false)
  | some b, none =>
    if away then (s.putDisk folder { phase := some .listing, source := b }, false)
    else (s.putDisk folder (listed R s b folder), true)
  | some b, some d =>
    if d.phase = none || d.source != b then (s, false)
    else if d.phase != some .listing then (s.putDisk folder { d with fresh := true }, true)
    else if away then (s, false)
    else (s.putDisk folder (listed R s b folder), true)

/-- The file call itself. A missing disk reads as no files, and a write makes it first. -/
def fileAnswer (R : Rules) (s : State) (id : Nat) (c : Call) (again : Bool) : State × List Effect :=
  match s.disk c.folder, c.op with
  | none, .list => s.finish id (.answered id c.folder [] [])
  | none, .write _ =>
    if again then s.finish id (.refused id)
    else enterMake R s id { c with maker := c.proc, after := .again }
  | none, _ => s.finish id (.refused id)
  | some d, op =>
    if d.phase = some .listing then s.finish id (.refused id)
    else match op with
      | .write key =>
        ((s.putDisk c.folder { d with written := key :: d.written, removed := d.removed.filter (· != key) }).changed
          c.folder).finish id (.wrote id)
      | _ => s.finish id (.answered id c.folder d.shown d.edited)

/-- One request of call `id` is answered, and the call runs to its next one. -/
def answer (R : Rules) (s : State) (id : Nat) (c : Call) (net : Net) : State × List Effect :=
  if net = .lost then s.finish id (.refused id)
  else match c.wait with
    | .put source =>
      let (next, usable) := putAnswer R s c.folder source (net = .away)
      if usable && net != .late then afterMake R next id c else next.finish id (.refused id)
    | .file =>
      let (next, effects) := fileAnswer R s id c c.again
      if net = .late then next.finish id (.refused id) else (next, effects)
    | wait =>
      if net = .late then s.finish id (.refused id)
      else match wait with
        | .openStatus => openStatus R s id c
        | .openFolders bucket => noOldFiles s id c c.proc bucket .file
        | .makeBytes bucket =>
          if (s.disk c.folder).isSome then s.waitFor id c (.put none)
          else if (s.settings c.maker).folders then s.waitFor id c (.makeFolders bucket)
          else s.finish id (.refused id)
        | .makeFolders bucket => noOldFiles s id c c.maker bucket (.put none)
        | .makeStatus => makeStatus R s id c
        | .mintFolders bucket =>
          if bucket = .right && !s.bucket.isEmpty then s.finish id (.refused id)
          else mintKeys (s.remember c.maker { s.memory c.maker with noOld := true }) id c
        | .makeKeys bucket => s.waitFor id c (.put (some bucket))
        | _ => (s, [])

/-- A call up to its first request. -/
def start (R : Rules) (s : State) (id : Nat) (c : Call) : State × List Effect :=
  match c.op with
  | .make => enterMake R s id { c with after := .done }
  | .mount => enterMake R s id { c with after := .file }
  | _ => enterFile R s id c

/-- Whether Convex can send the file server new keys (`refreshImport`). -/
def State.refreshes (s : State) : Bool :=
  (s.settings .convex).legacy != .unset && (s.settings .convex).keys

/-- `refreshImport` on the disks with an import that `which` names. -/
def State.refreshed (s : State) (which : Folder → Disk → Bool) : State :=
  if s.refreshes then
    { s with disk := fun f => (s.disk f).map fun d =>
        if d.phase.isSome && which f d then { d with fresh := true } else d }
  else s

/-- The workspace's disks with an import, in the order they were made. -/
def State.imports (s : State) : List (Folder × Disk) :=
  s.made.filterMap fun f => (s.disk f).bind fun d => if d.imports then some (f, d) else none

/-- The disks `verifyAll` comes to: it stops at the first that is not complete. -/
def reached : List (Folder × Disk) → List Folder
  | [] => []
  | (f, d) :: rest => f :: if d.phase == some .complete then reached rest else []

/-- `verifyAll` sends each disk it comes to new keys, a complete one too. -/
def State.forVerify (s : State) : State :=
  s.refreshed fun f _ => (reached s.imports).contains f

/-- The bucket without what one disk copied from it. -/
def without (bucket : List Object) (d : Disk) : List Object :=
  bucket.filter fun o => !d.items.any fun item => item.copied && item.key == o.key

/-- The file server deletes one disk's old objects. -/
def dropSource (s : State) (folder : Folder) (d : Disk) : State :=
  { s with
    bucket := without s.bucket d
    moved := set s.moved folder (s.moved folder ++ (d.items.filter (·.copied)).map (·.key))
    disk := set s.disk folder (some { d with deleting := true }) }

/-- The delete requests of `deleteSource`, disk by disk; the file server verifies each one again. -/
def dropSources (R : Rules) (s : State) (count : Nat) : List (Folder × Disk) → Option Nat → State × List Effect
  | [], _ => (s, [.sourceDeleted count])
  | (folder, d) :: rest, failsAt =>
    if failsAt = some 0 || (R.verifies && !d.verified s.bucket) then (s, [.operatorRefused])
    else dropSources R (dropSource s folder d) (count + (d.items.filter (·.copied)).length) rest
      (failsAt.map (· - 1))

/-- How often a cleanup tries to delete the old objects. -/
def cleanupTries : Nat := 3

/-- `CLOSE_PASSES`: how often it looks at a conversation's folder. -/
def closePasses : Nat := 3

def State.sweeps (s : State) (id : Nat) (c : Cleanup) (next : Sweep) : State × List Effect :=
  ({ s with cleanups := set s.cleanups id (some { c with next := next }) }, [])

def State.close (s : State) (id : Nat) (e : Effect) : State × List Effect :=
  ({ s with cleanups := set s.cleanups id none }, [e])

/-- The part of a cleanup that deletes disks: the conversation's own, or those the file server lists. -/
def sweepDisks (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  s.sweeps id c (if c.account then .disks else .drop [c.folder])

/-- Another look at a conversation's folder, or its end: the next cleanup takes it. -/
def sweepAgain (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  if c.passes = 0 then s.close id (.cleanupLeft id) else s.sweeps id { c with passes := c.passes - 1 } .mark

/-- Whether the file server takes the purge of a disk that is there. -/
def Cleanup.fits (R : Rules) (c : Cleanup) (now : Mark) : Bool :=
  c.account || match c.seen with
    | some seen => (!R.namesSeq || seen.seq == now.seq) && (!R.namesDisk || seen.born == now.born)
    | none => !R.objectsFirst

def objectsGone (R : Rules) (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  if !R.objectsFirst then s.close id (.cleaned id)
  else if c.account || c.seen.isSome then
    sweepDisks { s with sent := if c.account then s.sent else set s.sent c.folder c.seen } id c
  else s.sweeps id c .made

def objectsStay (R : Rules) (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  if R.objectsFirst && !R.keepsDisk then sweepDisks s id c else s.close id (.cleanupFailed id)

/-- A try at the old objects asks for keys first. -/
def sweepKeys (R : Rules) (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  let bucket := (s.settings .core).legacy
  if bucket = .unset then objectsStay R s id c else s.sweeps id c (.keys bucket)

/-- `deleteLegacyFiles` after its `assertNoOldFiles`: without the setting there is nothing to delete. -/
def sweepStart (R : Rules) (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  let bucket := (s.settings .core).legacy
  if bucket = .unset then objectsGone R s id c else sweepKeys R s id { c with bucket := bucket }

/-- `deleteLegacyFiles` up to its first request. -/
def sweepObjects (R : Rules) (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  let here := s.settings .core
  if !(R.looksAtEnd && s.mustLook R .core) then
    sweepStart R s id c
  else if !here.folders then objectsStay R s id c
  else s.sweeps id c (.look here.platform)

/-- A try at the old objects failed: the next one starts over. -/
def objectsFailed (R : Rules) (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  if c.tries = 0 then objectsStay R s id c else sweepKeys R s id { c with tries := c.tries - 1 }

/-- A cleanup up to its first request: only the folder of a conversation may be used again. -/
def cleanupStart (R : Rules) (s : State) (id : Nat) (c : Cleanup) : State × List Effect :=
  if !R.objectsFirst then sweepDisks s id c
  else if c.account then sweepObjects R s id c
  else s.sweeps id c .mark

/-- The disks left to delete, or the end of that part. -/
def sweepDrops (R : Rules) (s : State) (id : Nat) (c : Cleanup) : List Folder → State × List Effect
  | [] => if R.objectsFirst then s.close id (.cleaned id) else sweepObjects R s id c
  | left => s.sweeps id c (.drop left)

/-- The next page of old objects under the cleanup's prefix, in the order the bucket holds them. Keys to
another bucket are refused. -/
def nextPage (R : Rules) (s : State) (id : Nat) (c : Cleanup) (bucket : Setting) (seen : List Key) :
    State × List Effect :=
  let left := if bucket = .right then
      (s.bucket.map (·.key)).filter fun key => inside c.folder key && !seen.contains key else []
  if bucket = .unset then objectsFailed R s id c
  else if left.isEmpty then objectsGone R s id c
  else s.sweeps id c (.delete bucket (left.take 2) seen (2 < left.length))

/-- One request of a cleanup is answered, and it runs to its next one. -/
def sweep (R : Rules) (s : State) (id : Nat) (c : Cleanup) (net : Net) : State × List Effect :=
  match c.next with
  | .disks =>
    if net = .lost || net = .late then s.close id (.cleanupFailed id) else sweepDrops R s id c s.made
  | .drop folders =>
    if net = .lost then s.close id (.cleanupFailed id)
    else if (s.disk (folders.headD [])).isSome && !c.fits R (s.marks (folders.headD [])) then
      if net = .late then s.close id (.cleanupFailed id) else sweepAgain s id c
    else
      let s := s.drop (folders.headD []) c.account
      if net = .late then s.close id (.cleanupFailed id) else sweepDrops R s id c folders.tail
  | .delete bucket page seen more =>
    if net = .lost then objectsFailed R s id c
    else
      let gone := if net = .away then page.take 1 else page
      let s := { s with bucket := if bucket = .right then s.bucket.filter (!gone.contains ·.key) else s.bucket }
      if net = .late || gone.length < page.length then objectsFailed R s id c
      else if more then s.sweeps id c (.list bucket (seen ++ page))
      else objectsGone R s id c
  | .look bucket =>
    if net = .lost || net = .late || (bucket = .right && !s.bucket.isEmpty) then objectsStay R s id c
    else sweepStart R (s.remember .core { s.memory .core with noOld := true }) id c
  | .keys bucket =>
    if net = .lost || net = .late then objectsFailed R s id c
    else s.sweeps id c (.list (if bucket = c.bucket then bucket else .unset) [])
  | .list bucket seen =>
    if net = .lost || net = .late then objectsFailed R s id c else nextPage R s id c bucket seen
  | .mark =>
    if net = .lost || net = .late then s.close id (.cleanupFailed id)
    else if R.asksAgain && c.reopened.isSome then s.close id (.cleanupLeft id)
    else
      let c := { c with seen := (s.disk c.folder).map fun _ => s.marks c.folder, tries := cleanupTries - 1 }
      if c.seen.isNone then s.sweeps id c .trash else sweepObjects R s id c
  | .made =>
    if net = .lost || net = .late then s.close id (.cleanupFailed id)
    else if (s.disk c.folder).isSome then sweepAgain s id c
    else s.close id (.cleaned id)
  | .trash =>
    if net = .lost || net = .late then s.close id (.cleanupFailed id)
    else if R.asksAgain && c.reopened.isSome then s.close id (.cleanupLeft id)
    else sweepObjects R s id c

/-- `verify` and `deleteSource` up to the reports: none when a disk cannot be verified yet. -/
def reports (s : State) : Option (List Bool) :=
  if s.imports.all fun (_, d) => d.phase == some .complete && d.fresh then
    some (s.imports.map fun (_, d) => d.verified s.bucket)
  else none

def step (R : Rules) (s : State) : Input → State × List Effect
  | .configure p settings => ({ s with settings := set s.settings p settings }, [])
  | .restart p =>
    ({ s with memory := set s.memory p {}, cleanups := if p = .core then fun _ => none else s.cleanups,
              calls := fun id => (s.calls id).filter fun c => c.proc != p && c.maker != p }, [])
  | .begin id p folder op via =>
    if (s.calls id).isSome then (s, [])
    else start R s id { proc := p, folder := folder, op := op, via := via }
  | .answer id net =>
    match s.calls id with
    | some c => answer R s id c net
    | none => (s, [])
  | .edit folder key remove =>
    match s.disk folder with
    | some d =>
      if d.phase = some .listing then (s, [])
      else ((s.putDisk folder (if remove then
          { d with removed := key :: d.removed, written := d.written.filter (· != key) }
        else { d with written := key :: d.written, removed := d.removed.filter (· != key) })).changed folder, [])
    | none => (s, [])
  | .copy folder =>
    match s.disk folder with
    | some d =>
      if d.phase = some .copying && d.fresh then
        let items := d.items.map fun item => { item with copied := item.copied || holds s.bucket item }
        let whole := items.all fun item => item.copied || d.edited.contains item.key
        (s.putDisk folder { d with items := items, phase := some (if whole then .complete else .copying) }, [])
      else (s, [])
    | none => (s, [])
  | .expire folder =>
    match s.disk folder with
    | some d => (s.putDisk folder { d with fresh := false }, [])
    | none => (s, [])
  | .refreshKeys => (s.refreshed fun _ d => d.phase != some .complete, [])
  | .purge folder => (s.drop folder false, [])
  | .oldPut o => ({ s with bucket := s.bucket.filter (·.key != o.key) ++ [o] }, [])
  | .oldDelete key => ({ s with bucket := s.bucket.filter (·.key != key) }, [])
  | .verify =>
    let s := s.forVerify
    match reports s with
    | some all => (s, [.reports all])
    | none => (s, [.operatorRefused])
  | .deleteSource failsAt =>
    let s := s.forVerify
    match if R.verifies then reports s else some [true] with
    | some all => if !all.isEmpty && all.all id then dropSources R s 0 s.imports failsAt
      else (s, [.operatorRefused])
    | none => (s, [.operatorRefused])
  | .deleteLate folder =>
    match s.disk folder with
    | some d => if d.fresh && d.verified s.bucket then (dropSource s folder d, []) else (s, [])
    | none => (s, [])
  | .cleanup id folder =>
    if (s.cleanups id).isSome then (s, [])
    else
      let c : Cleanup :=
        { folder := folder.getD [], account := folder.isNone, tries := cleanupTries - 1, passes := closePasses - 1 }
      let s := { s with ended := match folder with
        | some f => set s.ended f true
        | none => fun _ => true }
      cleanupStart R s id c
  | .message folder =>
    ({ s with cleanups := fun id => (s.cleanups id).map fun c =>
        if !c.account && c.folder == folder && c.reopened.isNone then { c with reopened := some (s.marks folder) }
        else c }, [])
  | .again folder =>
    match s.sent folder with
    | some seen =>
      if s.ended folder && (s.disk folder).isSome && Cleanup.fits R { folder := folder, seen := some seen } (s.marks folder)
      then (s.drop folder false, []) else (s, [])
    | none => (s, [])
  | .sweep id net =>
    match s.cleanups id with
    | some c => sweep R s id c net
    | none => (s, [])

/-- A workspace with these old objects, and the settings core and Convex start with. -/
def system (R : Rules) (settings : Proc → Settings) (old : List Object) : System where
  State := State
  Input := Input
  Effect := Effect
  init := { settings := settings, bucket := old }
  step := step R

/-- The old files a folder's disk owes its readers: those in the bucket, and those moved out of it. -/
def due (s : State) (folder : Folder) : List Key :=
  (s.bucket.filter (takes folder ·.key)).map (·.key) ++ s.moved folder

/-- A7: `FILESYSTEM_BUCKET_NAME` names the bucket with the old files, or is not set and
`LEGACY_WORKSPACE_BUCKET` does. Beside a right one, the second may be wrong. -/
def Settings.Named (s : Settings) : Prop :=
  s.platform ≠ .wrong ∧ (s.legacy = .right ∨ s.platform = .right)

/-- A7 to A9 for one input. The settings are right, and `LEGACY_WORKSPACE_BUCKET` is not taken away while
a disk the process opened is missing. The old version has stopped. A purge finds no call running on the
disk, and no process that opened it without that setting. -/
def Fits (s : State) : Input → Prop
  | .configure p settings => settings.Named ∧
      (settings.legacy = .unset → ∀ f ∈ (s.memory p).opened, (s.disk f).isSome ∨ s.ended f = true)
  | .oldPut _ | .oldDelete _ => False
  | .purge folder => (∀ id c, s.calls id = some c → c.folder ≠ folder) ∧
      ∀ p, folder ∈ (s.memory p).opened → (s.settings p).legacy ≠ .unset
  | _ => True

/-- Every input of a run fits the state it meets. -/
def Legal (R : Rules) (s : State) : List Input → Prop
  | [] => True
  | i :: rest => Fits s i ∧ Legal R (step R s i).1 rest

/-- Who opens folders: the agents of the account, and the aliases of its partitioned channels. -/
structure Owners where
  agents : List Nat
  aliases : List Nat
  deriving Repr

/-- `ownedFolders`: whether core still names a folder for someone. -/
def owned (o : Owners) : Folder → Bool
  | top :: .hash h :: rest =>
    let ofAgent := top == .name 0 && o.agents.contains h
    match rest with
    | [] => ofAgent || top == .name 1 || o.aliases.any (top == .name ·)
    | inner :: _ => ofAgent && inner == .name 1
  | _ => false

/-- The folders `oldPrivateFolders` finds behind one key: at most two deep. -/
def foldersOf : Key → List Folder
  | a :: .hash h :: b :: .hash k :: _ :: _ => [[a, .hash h], [a, .hash h, b, .hash k]]
  | a :: .hash h :: _ :: _ => [[a, .hash h]]
  | _ => []

/-- `oldPrivateFolders`: nothing without the setting. -/
def oldFolders (s : State) : List Folder :=
  if (s.settings .convex).legacy = .right then
    (s.bucket.flatMap fun o => foldersOf o.key).eraseDups
  else []

/-- `status`: the old folders without a disk, those with an owner first. -/
def waiting (s : State) (o : Owners) : List Folder × List Folder :=
  ((oldFolders s).filter fun f => (s.disk f).isNone).partition (owned o)

end Spec.Sandbox.Cutover
