import { Paperclip } from 'lucide-react'
import type { SearchHit } from '../api'
import { t } from '../i18n'

/** An attached file that has the words of a search, with the text around them. */
export function FoundInFile({ file }: { file: SearchHit['files'][number] }) {
  return (
    <>
      <div className="small found-in-file"><Paperclip size={13} aria-hidden="true" /> {t('Found in the file {filename}', { filename: file.filename })}</div>
      {/* server-generated snippet: escaped text + <b> highlights */}
      {file.snippet && <div className="r-snippet" dangerouslySetInnerHTML={{ __html: file.snippet }} />}
    </>
  )
}
